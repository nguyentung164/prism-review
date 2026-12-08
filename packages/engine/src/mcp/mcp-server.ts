import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';
import { Minimatch } from 'minimatch';
import type {
  ArchifyBeforeAfterItem,
  ArchifyDiagramBundle,
  ArchifyDiagramKind,
  ArchifySequenceParticipant,
  ArchifySequenceStep,
  ArchitectureGraph,
  DetectedPrRoute,
  Finding,
  FindingSeverity,
  McpConfigResponse,
  McpToolInfo,
  PrRuntimeVerificationRun,
  PrTestCase,
  PrTestPlan,
  ReviewProvider,
  ReviewRun,
  RunPrVerificationRequest,
  SelfHealingProposal,
  SelfHealingReport,
  WorkingTreeMode,
} from '@prism/shared';
import { buildArchitectureGraph } from '../analyzer/architecture-graph.js';
import { ReviewPipelineManager } from '../pipeline.js';
import { loadEffectiveRules } from '../rules/loader.js';
import { applyFindingFixToLocalFile, undoLocalPatch } from '../rules/local-patch.js';
import { closeDb, getDb, type PrismDatabase } from '../storage/db.js';
import { generateIntentDrivenTestPlan } from '../testing/prd-intent-planner.js';
import { exportPlaywrightSpecToRepo } from '../testing/spec-exporter.js';

// ============================================================================
// Constants & Protocol Metadata
// ============================================================================

const MCP_PROTOCOL_VERSION = '2024-11-05';
const MCP_SERVER_NAME = 'prism-review';
const MCP_SERVER_VERSION = '0.1.0';

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

const VALID_SEVERITIES = new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info']);
const VALID_PROVIDERS = new Set<ReviewProvider>(['ast-only', 'claude-cli', 'codex-cli', 'both']);
const VALID_WORKING_TREE_MODES = new Set<WorkingTreeMode>(['all', 'staged', 'unstaged']);
const VALID_DIAGRAM_KINDS = new Set<ArchifyDiagramKind>(['architecture', 'sequence', 'before-after']);

// ============================================================================
// Extension Hooks & Public Types
// ============================================================================

export interface PrismMcpExtensions {
  /** Optional injected database instance (defaults to shared getDb()) */
  db?: PrismDatabase;
  /** Optional injected ReviewPipelineManager instance */
  pipeline?: ReviewPipelineManager;
  /** Group A: Build full Archify multi-diagram bundle with layout validation */
  buildArchifyBundle?: (
    run: ReviewRun,
  ) => ArchifyDiagramBundle | Promise<ArchifyDiagramBundle>;
  /** Group B1: Generate a PR-aware Playwright E2E test plan */
  generatePrTestPlan?: (
    run: ReviewRun,
    options?: { baseUrl?: string },
  ) => PrTestPlan | Promise<PrTestPlan>;
  /** Group B2: Execute Playwright headless Chromium verification */
  runPrRuntimeVerification?: (
    run: ReviewRun,
    request?: RunPrVerificationRequest,
    plan?: PrTestPlan,
  ) => PrRuntimeVerificationRun | Promise<PrRuntimeVerificationRun>;
  /** Group C1: Scan .spec.ts files for selectors broken by PR template/CSS diffs */
  analyzeSelfHealing?: (
    run: ReviewRun,
    options?: { specGlob?: string },
  ) => SelfHealingReport | Promise<SelfHealingReport>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

// ============================================================================
// Tool Catalog (9 PrismReview Closed-Loop MCP Tools)
// ============================================================================

export const PRISM_MCP_TOOLS: McpToolInfo[] = [
  {
    name: 'prism_review_working_tree',
    description:
      'Review uncommitted and/or staged working tree changes in a local repository with deterministic AST, Repo DNA, Hygiene, Semantic Diff, and Blast Radius analysis. Returns runId, health score, top findings with file:line and suggested fixes, circular dependencies, and blast radius.',
    category: 'review',
  },
  {
    name: 'prism_review_pr',
    description:
      'Review a GitHub Pull Request (prNumber) or local git branch/commit diff (baseRef..headRef) with deterministic AST, Repo DNA, Hygiene, Semantic Diff, Compiler Ground-Truth, and Blast Radius analysis.',
    category: 'review',
  },
  {
    name: 'prism_get_archify_diagrams',
    description:
      'Generate deterministic Architecture, Sequence Flow, and Before/After Mermaid diagrams plus layout validation score for a PrismReview run.',
    category: 'archify',
  },
  {
    name: 'prism_generate_test_plan',
    description:
      'Generate a PR-aware Playwright E2E Test Plan (PrTestPlan) targeting changed routes, components, templates, and APIs for a PrismReview run.',
    category: 'testsprite',
  },
  {
    name: 'prism_run_e2e_verify',
    description:
      'Execute Playwright headless Chromium verification against a local baseUrl (or PR sandbox) and return structured failures, console/network errors, root causes, and a closed-loop auto-fix prompt.',
    category: 'testsprite',
  },
  {
    name: 'prism_self_heal_selectors',
    description:
      'Scan .spec.ts test files for selectors broken by PR DOM, CSS class, or data-testid changes and return Autify-style self-healing patch proposals with confidence scores.',
    category: 'autify',
  },
  {
    name: 'prism_apply_local_fix',
    description:
      'Apply a PrismReview finding fix (or custom replacement) atomically to the local file on disk and return a patchId for safe undo. Pass undoPatchId to safely revert a prior patch.',
    category: 'review',
  },
  {
    name: 'prism_verify_business_flow',
    description:
      'Run PRD/Intent-driven business-flow E2E verification + Regression Memory + optional authenticated Playwright session & Backend API security/contract checks in one closed-loop call.',
    category: 'testsprite',
  },
  {
    name: 'prism_export_playwright_spec',
    description:
      'Export a standalone, vendor-free @playwright/test .spec.ts regression file (with healed selectors and optional API contract tests) directly into the Git repository.',
    category: 'testsprite',
  },
];

const TOOL_DESCRIPTIONS = new Map(PRISM_MCP_TOOLS.map((t) => [t.name, t.description]));

const MCP_TOOL_DEFINITIONS: McpToolSchema[] = [
  {
    name: 'prism_review_working_tree',
    description: TOOL_DESCRIPTIONS.get('prism_review_working_tree')!,
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: 'Absolute or relative path to the local git repository.',
        },
        mode: {
          type: 'string',
          enum: ['all', 'staged', 'unstaged'],
          default: 'all',
          description: 'Which working tree changes to review: all uncommitted, staged only, or unstaged only.',
        },
        provider: {
          type: 'string',
          enum: ['ast-only', 'claude-cli', 'codex-cli', 'both'],
          default: 'ast-only',
          description: 'Review engine provider. Use ast-only for fastest deterministic local feedback.',
        },
        maxFindings: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 25,
          description: 'Maximum number of prioritized findings to return.',
        },
        severityFilter: {
          type: 'array',
          items: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
          description: 'Optional severity filter for returned findings.',
        },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'prism_review_pr',
    description: TOOL_DESCRIPTIONS.get('prism_review_pr')!,
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: 'Absolute or relative path to the local git repository.',
        },
        prNumber: {
          type: 'integer',
          minimum: 1,
          description: 'GitHub Pull Request number (fetched via gh CLI). Omit to diff local refs.',
        },
        baseRef: {
          type: 'string',
          description: 'Base git ref for branch/commit diff (e.g. "main", "origin/main", "HEAD~1").',
        },
        headRef: {
          type: 'string',
          description: 'Head git ref for branch/commit diff (defaults to "HEAD").',
        },
        provider: {
          type: 'string',
          enum: ['ast-only', 'claude-cli', 'codex-cli', 'both'],
          default: 'ast-only',
          description: 'Review engine provider.',
        },
        maxFindings: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 25,
          description: 'Maximum number of prioritized findings to return.',
        },
        severityFilter: {
          type: 'array',
          items: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
          description: 'Optional severity filter for returned findings.',
        },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'prism_get_archify_diagrams',
    description: TOOL_DESCRIPTIONS.get('prism_get_archify_diagrams')!,
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'PrismReview run ID returned by prism_review_working_tree or prism_review_pr.',
        },
        repoPath: {
          type: 'string',
          description: 'Repository path used to locate the latest review run (or run a fresh scan) if runId is omitted.',
        },
        diagrams: {
          type: 'array',
          items: { type: 'string', enum: ['architecture', 'sequence', 'before-after'] },
          description: 'Optional subset of diagrams to include (defaults to all three).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prism_generate_test_plan',
    description: TOOL_DESCRIPTIONS.get('prism_generate_test_plan')!,
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'PrismReview run ID returned by prism_review_working_tree or prism_review_pr.',
        },
        repoPath: {
          type: 'string',
          description: 'Repository path used to locate the latest review run if runId is omitted.',
        },
        baseUrl: {
          type: 'string',
          default: 'http://localhost:4200',
          description: 'Base URL of the local development server (e.g. "http://localhost:4200").',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prism_run_e2e_verify',
    description: TOOL_DESCRIPTIONS.get('prism_run_e2e_verify')!,
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'PrismReview run ID returned by prism_review_working_tree or prism_review_pr.',
        },
        repoPath: {
          type: 'string',
          description: 'Repository path used to locate the latest review run if runId is omitted.',
        },
        baseUrl: {
          type: 'string',
          description: 'Live local dev server URL (e.g. "http://localhost:4200"). If omitted, executes in PR sandbox mode.',
        },
        testCaseIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of test case IDs from PrTestPlan to execute.',
        },
        enableSelfHealing: {
          type: 'boolean',
          default: true,
          description: 'Enable Autify-style automatic selector healing during Playwright execution.',
        },
        viewport: {
          type: 'object',
          properties: {
            width: { type: 'integer', minimum: 320, maximum: 3840 },
            height: { type: 'integer', minimum: 320, maximum: 2160 },
          },
          required: ['width', 'height'],
          description: 'Optional browser viewport dimensions.',
        },
        includeScreenshots: {
          type: 'boolean',
          default: false,
          description: 'Include raw base64 PNG screenshot data URLs in the JSON payload (omitted by default to keep agent context compact).',
        },
        authProfileId: {
          type: 'string',
          description: 'Optional saved encrypted Playwright storageState profile ID for authenticated routes.',
        },
        prdMarkdown: {
          type: 'string',
          description: 'Optional PRD / acceptance criteria markdown for intent-driven business flow test generation.',
        },
        includeBackendApi: {
          type: 'boolean',
          default: false,
          description: 'Also run real Backend API functional, auth (401/403), bad-payload (400/422), and DTO schema contract checks.',
        },
        apiBaseUrl: {
          type: 'string',
          description: 'Optional separate backend API base URL (defaults to baseUrl).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prism_self_heal_selectors',
    description: TOOL_DESCRIPTIONS.get('prism_self_heal_selectors')!,
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'PrismReview run ID returned by prism_review_working_tree or prism_review_pr.',
        },
        repoPath: {
          type: 'string',
          description: 'Repository path used to locate the latest review run if runId is omitted.',
        },
        specGlob: {
          type: 'string',
          description: 'Optional glob or filename filter for .spec.ts files to scan.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prism_apply_local_fix',
    description: TOOL_DESCRIPTIONS.get('prism_apply_local_fix')!,
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'PrismReview run ID containing the target finding (required when applying a fix).',
        },
        findingId: {
          type: 'string',
          description: 'Finding ID to patch locally on disk (required when applying a fix).',
        },
        suggestedCode: {
          type: 'string',
          description: 'Optional replacement code override (defaults to finding githubSuggestion/suggestion or ast-grep fixPattern).',
        },
        markAccepted: {
          type: 'boolean',
          default: true,
          description: 'Mark the finding decision as "accepted" in PrismReview SQLite DB after applying.',
        },
        undoPatchId: {
          type: 'string',
          description: 'If provided, safely reverts a previously applied local patch by its patchId instead of applying a new fix.',
        },
        forceUndo: {
          type: 'boolean',
          default: false,
          description: 'Force revert even if the file changed externally after the patch was applied.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prism_verify_business_flow',
    description: TOOL_DESCRIPTIONS.get('prism_verify_business_flow')!,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'PrismReview run ID.' },
        repoPath: { type: 'string', description: 'Repository path used to locate the latest review run if runId is omitted.' },
        baseUrl: { type: 'string', description: 'Live local frontend dev server URL (e.g. http://localhost:4200).' },
        prdMarkdown: { type: 'string', description: 'PRD, Jira ticket, or acceptance criteria markdown.' },
        authProfileId: { type: 'string', description: 'Optional saved encrypted auth session profile ID.' },
        includeBackendApi: { type: 'boolean', default: true, description: 'Include Backend API functional, auth & negative payload checks.' },
        apiBaseUrl: { type: 'string', description: 'Optional separate backend API base URL.' },
        bearerToken: { type: 'string', description: 'Optional Bearer token for Backend API happy-path checks.' },
        enableSelfHealing: { type: 'boolean', default: true },
        includeScreenshots: { type: 'boolean', default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'prism_export_playwright_spec',
    description: TOOL_DESCRIPTIONS.get('prism_export_playwright_spec')!,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'PrismReview run ID.' },
        repoPath: { type: 'string', description: 'Repository path used to locate the latest review run if runId is omitted.' },
        outputPath: { type: 'string', description: 'Relative path inside repository (e.g. tests/prism-review/pr-42.spec.ts).' },
        overwrite: { type: 'boolean', default: true },
        includeApiTests: { type: 'boolean', default: true },
        onlyPassedOrHealed: { type: 'boolean', default: false },
        baseUrl: { type: 'string', description: 'Optional live frontend base URL for exported Playwright spec.' },
        prdMarkdown: { type: 'string', description: 'Optional PRD / acceptance criteria markdown for intent-driven tests.' },
      },
      additionalProperties: false,
    },
  },
];

// ============================================================================
// MCP Client Configuration Snippets (Claude Code, Cursor, Codex CLI)
// ============================================================================

function resolveDefaultCliDistPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  // Both src/mcp/mcp-server.ts and dist/mcp/mcp-server.js sit two levels below packages/engine
  const engineRoot = path.resolve(currentDir, '../..');
  return path.resolve(engineRoot, 'dist/cli.js');
}

function isScriptPath(target: string): boolean {
  return /\.(?:[cm]?js|[cm]?ts)$/i.test(target.trim());
}

export function getMcpConfigSnippet(cliScriptPath?: string): McpConfigResponse {
  let command: string;
  let args: string[];

  const explicit = cliScriptPath?.trim();
  if (explicit) {
    if (isScriptPath(explicit)) {
      command = 'node';
      args = [path.resolve(expandHome(explicit)), 'mcp'];
    } else {
      command = explicit;
      args = ['mcp'];
    }
  } else {
    const installedWrapper = path.join(os.homedir(), '.local', 'bin', 'prism');
    if (fs.existsSync(installedWrapper)) {
      command = installedWrapper;
      args = ['mcp'];
    } else {
      command = 'node';
      args = [resolveDefaultCliDistPath(), 'mcp'];
    }
  }

  const mcpServerEntry = {
    command,
    args,
  };

  const claudeCodeJson = JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_NAME]: mcpServerEntry,
      },
    },
    null,
    2,
  );

  const cursorJson = JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_NAME]: mcpServerEntry,
      },
    },
    null,
    2,
  );

  const codexToml = [
    '[mcp_servers.prism-review]',
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ].join('\n');

  return {
    serverName: MCP_SERVER_NAME,
    command,
    args,
    claudeCodeJson,
    cursorJson,
    codexToml,
    tools: PRISM_MCP_TOOLS.map((t) => ({ ...t })),
  };
}

// ============================================================================
// Internal Helpers
// ============================================================================

interface CachedMcpVerificationContext {
  verification: PrRuntimeVerificationRun;
  baseUrl?: string;
  prdMarkdown?: string;
}

const MAX_CACHED_MCP_VERIFICATIONS = 20;
const mcpVerificationCache = new Map<string, CachedMcpVerificationContext>();

function cacheMcpVerification(runId: string, entry: CachedMcpVerificationContext): void {
  mcpVerificationCache.delete(runId);
  mcpVerificationCache.set(runId, entry);
  while (mcpVerificationCache.size > MAX_CACHED_MCP_VERIFICATIONS) {
    const oldest = mcpVerificationCache.keys().next().value;
    if (oldest === undefined) break;
    mcpVerificationCache.delete(oldest);
  }
}

function logStderr(message: string): void {
  try {
    process.stderr.write(`[prism-mcp] ${message}\n`);
  } catch {
    // Ignore stderr write errors when parent closed stderr pipe
  }
}

function expandHome(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function readOptionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key];
  return typeof val === 'boolean' ? val : undefined;
}

function readOptionalInt(
  obj: Record<string, unknown>,
  key: string,
  min?: number,
  max?: number,
): number | undefined {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
  const intVal = Math.trunc(val);
  if (min !== undefined && intVal < min) return min;
  if (max !== undefined && intVal > max) return max;
  return intVal;
}

function readSeverityFilter(obj: Record<string, unknown>): Set<FindingSeverity> | null {
  const raw = obj.severityFilter;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const result = new Set<FindingSeverity>();
  for (const item of raw) {
    if (typeof item === 'string' && VALID_SEVERITIES.has(item as FindingSeverity)) {
      result.add(item as FindingSeverity);
    }
  }
  return result.size > 0 ? result : null;
}

function readProvider(obj: Record<string, unknown>): ReviewProvider {
  const raw = readOptionalString(obj, 'provider');
  if (raw && VALID_PROVIDERS.has(raw as ReviewProvider)) {
    return raw as ReviewProvider;
  }
  return 'ast-only';
}

function resolveDbAndPipeline(extensions?: PrismMcpExtensions): {
  db: PrismDatabase;
  pipeline: ReviewPipelineManager;
} {
  const db = extensions?.db ?? getDb();
  const pipeline = extensions?.pipeline ?? new ReviewPipelineManager(db);
  return { db, pipeline };
}

async function resolveReviewRun(
  args: Record<string, unknown>,
  extensions?: PrismMcpExtensions,
): Promise<ReviewRun> {
  const { db, pipeline } = resolveDbAndPipeline(extensions);
  const runId = readOptionalString(args, 'runId');
  if (runId) {
    const run = db.getRun(runId);
    if (!run) {
      throw new Error(
        `Review run "${runId}" was not found. Run prism_review_working_tree or prism_review_pr first.`,
      );
    }
    return run;
  }

  const rawRepoPath = readOptionalString(args, 'repoPath');
  if (rawRepoPath) {
    const resolvedRepo = path.resolve(expandHome(rawRepoPath));
    const recent = db.listRuns(resolvedRepo, 5);
    const preferred = recent.find((r) => r.status === 'completed') ?? recent[0];
    if (preferred) {
      const full = db.getRun(preferred.id);
      if (full) return full;
    }

    logStderr(`No cached run for ${resolvedRepo}; running fast ast-only working tree scan...`);
    return pipeline.runReviewAndWait({
      repoPath: resolvedRepo,
      workingTreeMode: 'all',
      provider: 'ast-only',
      smartScope: true,
    });
  }

  const recentAny = db.listRuns(undefined, 5);
  const latest = recentAny.find((r) => r.status === 'completed') ?? recentAny[0];
  if (latest) {
    const full = db.getRun(latest.id);
    if (full) return full;
  }

  throw new Error(
    'Missing runId or repoPath. Pass a runId from prism_review_working_tree / prism_review_pr or provide repoPath.',
  );
}

function formatReviewRunForAgent(
  run: ReviewRun,
  options: { maxFindings: number; severityFilter: Set<FindingSeverity> | null },
): Record<string, unknown> {
  const activeFindings = run.findings.filter((f) => {
    if (f.shadow === true) return false;
    if (f.decision === 'dismissed' || f.decision === 'false-positive') return false;
    if (options.severityFilter && !options.severityFilter.has(f.severity)) return false;
    return true;
  });

  const sortedFindings = [...activeFindings].sort(
    (a, b) =>
      (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) ||
      a.filePath.localeCompare(b.filePath) ||
      a.line - b.line,
  );

  const topFindings = sortedFindings.slice(0, options.maxFindings).map((f) => ({
    id: f.id,
    severity: f.severity,
    category: f.category,
    source: f.source,
    ruleId: f.ruleId,
    ruleName: f.ruleName,
    filePath: f.filePath,
    line: f.line,
    ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    title: f.title,
    message: f.editedMessage ?? f.message,
    ...(f.suggestion ? { suggestion: f.suggestion } : {}),
    ...(f.githubSuggestion ? { githubSuggestion: f.githubSuggestion } : {}),
    ...(f.codeSnippet ? { codeSnippet: f.codeSnippet } : {}),
    ...(f.duplicateMatch
      ? {
          duplicateOf: {
            existingSymbol: f.duplicateMatch.existingAsset.name,
            existingFilePath: f.duplicateMatch.existingAsset.filePath,
            existingLine: f.duplicateMatch.existingAsset.line,
            matchType: f.duplicateMatch.matchType,
            similarity: f.duplicateMatch.similarity,
          },
        }
      : {}),
    decision: f.decision,
    canAutoFix:
      f.githubSuggestion !== undefined ||
      Boolean(f.suggestion && /```[\s\S]+?```/.test(f.suggestion)),
  }));

  const graph = run.architectureGraph ?? buildArchitectureGraph(run);

  const circularDependencies = [
    ...graph.edges
      .filter((e) => e.kind === 'circular')
      .map((e) => {
        const src = graph.nodes.find((n) => n.id === e.source);
        const dst = graph.nodes.find((n) => n.id === e.target);
        return {
          source: src?.filePath ?? e.source,
          target: dst?.filePath ?? e.target,
          label: e.label ?? 'circular dependency',
          bidirectional: Boolean(e.bidirectional),
        };
      }),
    ...run.findings
      .filter((f) => f.ruleId === 'hygiene-circular-dependency')
      .map((f) => ({
        source: f.filePath,
        target: f.title,
        label: f.message,
        bidirectional: true,
      })),
  ].slice(0, 20);

  const blastRadiusCallers = run.units
    .flatMap((unit) =>
      unit.blastRadius
        .filter((c) => !c.inPr)
        .map((c) => ({
          unitId: unit.id,
          unitName: unit.name,
          filePath: c.filePath,
          line: c.line,
          symbol: c.symbol,
          compilerBroken: Boolean(c.compilerBroken),
          ...(c.compilerCode ? { compilerCode: c.compilerCode } : {}),
          ...(c.compilerMessage ? { compilerMessage: c.compilerMessage } : {}),
        })),
    )
    .sort((a, b) => Number(b.compilerBroken) - Number(a.compilerBroken))
    .slice(0, 25);

  const highRiskUnits = run.units
    .filter((u) => u.riskTier === 'critical' || u.riskTier === 'high')
    .sort((a, b) => b.riskScore - a.riskScore)
    .slice(0, 15)
    .map((u) => ({
      id: u.id,
      name: u.name,
      kind: u.kind,
      featureCluster: u.featureCluster,
      riskTier: u.riskTier,
      riskScore: u.riskScore,
      riskReasons: u.riskReasons,
      findingCount: u.findingCounts.total,
      externalCallerCount: u.blastRadius.filter((c) => !c.inPr).length,
    }));

  return {
    runId: run.id,
    status: run.status,
    ...(run.error ? { error: run.error } : {}),
    repoPath: run.repoPath,
    repoName: run.repoName,
    pr: {
      id: run.pr.id,
      source: run.pr.source,
      ...(run.pr.number !== undefined ? { number: run.pr.number } : {}),
      title: run.pr.title,
      baseRef: run.pr.baseRef,
      headRef: run.pr.headRef,
      changedFiles: run.pr.changedFiles,
      additions: run.pr.additions,
      deletions: run.pr.deletions,
    },
    healthScore: run.summary.healthScore,
    summary: run.summary,
    totalMatchingFindings: activeFindings.length,
    returnedFindingsCount: topFindings.length,
    topFindings,
    circularDependencies,
    blastRadius: {
      totalExternalCallers: blastRadiusCallers.length,
      brokenByCompiler: blastRadiusCallers.filter((c) => c.compilerBroken).length,
      callers: blastRadiusCallers,
    },
    highRiskUnits,
    ...(run.compilerCheck ? { compilerCheck: run.compilerCheck } : {}),
    ...(run.deltaSummary ? { deltaSummary: run.deltaSummary } : {}),
    nextActions: [
      topFindings.length > 0
        ? `Call prism_apply_local_fix with runId="${run.id}" and findingId to patch a finding directly on disk.`
        : 'No blocking findings detected in this diff.',
      `Call prism_get_archify_diagrams with runId="${run.id}" to inspect architecture, sequence, and before/after Mermaid diagrams.`,
      `Call prism_generate_test_plan or prism_run_e2e_verify with runId="${run.id}" to verify changed routes in Playwright.`,
    ],
  };
}

// ============================================================================
// Standalone Deterministic Fallbacks (when Wave 2 extensions are omitted)
// ============================================================================

function sanitizeMermaidText(raw: string, maxLen = 48): string {
  const cleaned = raw
    .replace(/["`<>]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Item';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function laneToSequenceRole(
  lane: ArchitectureGraph['nodes'][number]['lane'],
): ArchifySequenceParticipant['role'] {
  switch (lane) {
    case 'ui-components':
      return 'ui';
    case 'routing-auth':
      return 'route';
    case 'core-services':
      return 'service';
    case 'contracts':
      return 'state';
    case 'external':
      return 'external';
    default:
      return 'service';
  }
}

function buildFallbackArchifyBundle(run: ReviewRun): ArchifyDiagramBundle {
  const architecture = run.architectureGraph ?? buildArchitectureGraph(run);

  // 1. Sequence Flow derived deterministically from architecture graph
  const participants: ArchifySequenceParticipant[] = architecture.nodes.slice(0, 10).map((n) => ({
    id: n.id.replace(/[^a-zA-Z0-9_]/g, '_'),
    label: n.label,
    sublabel: n.sublabel,
    role: laneToSequenceRole(n.lane),
    filePath: n.filePath,
    unitId: n.unitId,
    riskTier: n.riskTier,
  }));

  const participantIdByNodeId = new Map<string, string>();
  architecture.nodes.slice(0, 10).forEach((n, idx) => {
    participantIdByNodeId.set(n.id, participants[idx].id);
  });

  const steps: ArchifySequenceStep[] = [];
  let order = 1;
  for (const edge of architecture.edges) {
    const fromId = participantIdByNodeId.get(edge.source);
    const toId = participantIdByNodeId.get(edge.target);
    if (!fromId || !toId) continue;
    const kind: ArchifySequenceStep['kind'] =
      edge.kind === 'circular'
        ? 'circular'
        : edge.kind === 'blast-radius' && edge.diagnosticCode
          ? 'broken'
          : 'call';
    steps.push({
      id: `step-${order}`,
      order,
      fromId,
      toId,
      label: edge.label ?? edge.kind,
      kind,
      ...(edge.diagnosticCode ? { diagnosticCode: edge.diagnosticCode } : {}),
    });
    order++;
    if (steps.length >= 20) break;
  }

  const seqLines: string[] = ['sequenceDiagram'];
  if (participants.length === 0) {
    seqLines.push('  participant PR as PR Diff');
    seqLines.push('  Note over PR: No reviewable architectural participants');
  } else {
    for (const p of participants) {
      seqLines.push(`  participant ${p.id} as ${sanitizeMermaidText(p.label, 36)}`);
    }
    for (const step of steps) {
      const arrow = step.kind === 'broken' || step.kind === 'circular' ? '--x' : '->>';
      seqLines.push(`  ${step.fromId}${arrow}${step.toId}: ${sanitizeMermaidText(step.label, 42)}`);
    }
  }

  // 2. Before/After impact items derived from units & external blast radius
  const items: ArchifyBeforeAfterItem[] = [];
  let added = 0;
  let modified = 0;
  let removed = 0;
  let brokenExternal = 0;

  for (const unit of run.units) {
    if (unit.riskTier === 'noise') continue;
    const allAdded = unit.files.length > 0 && unit.files.every((f) => f.status === 'added');
    const allDeleted = unit.files.length > 0 && unit.files.every((f) => f.status === 'deleted');
    const status: ArchifyBeforeAfterItem['status'] = allAdded
      ? 'added'
      : allDeleted
        ? 'removed'
        : 'modified';
    if (status === 'added') added++;
    else if (status === 'removed') removed++;
    else modified++;

    items.push({
      id: unit.id,
      label: unit.name,
      sublabel: unit.featureCluster || unit.basePath,
      status,
      chapter: unit.readingChapter ?? 'ui-components',
      filePath: unit.files[0]?.path ?? unit.basePath,
      unitId: unit.id,
      beforeSummary: status === 'added' ? 'Not present before PR' : `-${unit.totalDeletions} lines`,
      afterSummary:
        status === 'removed'
          ? 'Removed in PR'
          : `+${unit.totalAdditions} lines (${unit.findingCounts.total} findings)`,
      deltaLines: { added: unit.totalAdditions, removed: unit.totalDeletions },
      findingCount: unit.findingCounts.total,
    });
  }

  for (const node of architecture.nodes) {
    if (node.isExternal && node.compilerErrorCount > 0) {
      brokenExternal++;
      items.push({
        id: node.id,
        label: node.label,
        sublabel: node.sublabel,
        status: 'broken-external',
        chapter: 'external',
        filePath: node.filePath,
        beforeSummary: 'Compiled cleanly before PR',
        afterSummary: `${node.compilerErrorCount} compiler error(s) in external caller`,
        deltaLines: { added: 0, removed: 0 },
        findingCount: node.compilerErrorCount,
        isExternal: true,
      });
    }
  }

  const circularPairs =
    (architecture.stats as { circularCycleCount?: number }).circularCycleCount ??
    architecture.stats.circularEdgeCount;
  const baLines: string[] = [
    'flowchart TB',
    '  subgraph before_state["Before PR"]',
    `    b_units["${modified + removed} existing unit(s)"]`,
    '  end',
    '  subgraph after_state["After PR"]',
    `    a_added["+${added} added / ${modified} modified / -${removed} removed"]`,
    ...(brokenExternal > 0
      ? [`    a_broken["${brokenExternal} broken external caller(s)"]`]
      : []),
    ...(circularPairs > 0 ? [`    a_circ["${circularPairs} circular dependency edge(s)"]`] : []),
    '  end',
    '  b_units --> a_added',
  ];

  const edgeCrossingsEstimate = Math.max(
    0,
    Math.floor(Math.max(0, architecture.edges.length - architecture.nodes.length) / 2),
  );
  const validationScore = Math.max(60, 100 - edgeCrossingsEstimate * 3);

  return {
    generatedAt: new Date().toISOString(),
    runId: run.id,
    prTitle: run.pr.title,
    repoName: run.repoName,
    architecture,
    sequence: {
      participants,
      steps,
      mermaid: seqLines.join('\n'),
    },
    beforeAfter: {
      items: items.slice(0, 40),
      summary: {
        added,
        modified,
        removed,
        brokenExternal,
        circularPairs,
      },
      mermaid: baLines.join('\n'),
    },
    validation: {
      valid: true,
      score: validationScore,
      edgeCrossingsEstimate,
      labelOverlapCount: 0,
      issues: [],
    },
  };
}

function inferRouteFromUnitPath(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  const featureMatch = norm.match(/(?:features|pages|views|modules|routes)\/([a-zA-Z0-9_-]+)/i);
  if (featureMatch?.[1]) {
    return `/${featureMatch[1].toLowerCase()}`;
  }
  return '/';
}

function buildFallbackPrTestPlan(run: ReviewRun, baseUrl = 'http://localhost:4200'): PrTestPlan {
  const allFiles = run.units.flatMap((u) => u.files);
  const hasAngular = allFiles.some(
    (f) =>
      f.role === 'component-ts' ||
      f.role === 'component-html' ||
      f.path.endsWith('.component.ts') ||
      f.path.endsWith('.routes.ts'),
  );
  const hasReact = allFiles.some((f) => /\.(?:tsx|jsx)$/i.test(f.path));
  const hasVue = allFiles.some((f) => f.path.endsWith('.vue'));
  const detectedFramework: PrTestPlan['detectedFramework'] = hasAngular
    ? 'angular'
    : hasReact
      ? 'react'
      : hasVue
        ? 'vue'
        : 'generic';

  const routeMap = new Map<string, DetectedPrRoute>();
  for (const unit of run.units) {
    if (unit.riskTier === 'noise') continue;
    const primaryPath = unit.files[0]?.path ?? unit.basePath;
    const routePath = inferRouteFromUnitPath(primaryPath);
    if (!routeMap.has(routePath)) {
      routeMap.set(routePath, {
        path: routePath,
        componentName: unit.name,
        filePath: primaryPath,
        changedInPr: true,
      });
    }
  }
  if (routeMap.size === 0) {
    routeMap.set('/', { path: '/', filePath: '', changedInPr: false });
  }

  const detectedRoutes = Array.from(routeMap.values()).slice(0, 12);
  const testCases: PrTestCase[] = detectedRoutes.slice(0, 8).map((route, idx) => {
    const relatedUnit = run.units.find(
      (u) => (u.files[0]?.path ?? u.basePath) === route.filePath,
    );
    const relatedFindingIds = relatedUnit
      ? run.findings.filter((f) => f.unitId === relatedUnit.id).map((f) => f.id)
      : [];
    const targetUrl = `${baseUrl.replace(/\/+$/, '')}${route.path}`;
    const caseId = `tc-${idx + 1}`;
    const title = `Route smoke & console health: ${route.path}`;

    const playwrightCode = [
      `test(${JSON.stringify(title)}, async ({ page }) => {`,
      `  const consoleErrors: string[] = [];`,
      `  const pageErrors: string[] = [];`,
      `  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });`,
      `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
      `  const response = await page.goto(${JSON.stringify(targetUrl)}, { waitUntil: 'networkidle' });`,
      `  expect(response?.status() ?? 200).toBeLessThan(500);`,
      `  await expect(page.locator('body')).toBeVisible();`,
      `  expect(consoleErrors).toEqual([]);`,
      `  expect(pageErrors).toEqual([]);`,
      `});`,
    ].join('\n');

    return {
      id: caseId,
      title,
      description: `Verifies ${route.componentName ?? route.path} renders without 5xx responses, console errors, or uncaught exceptions.`,
      category: 'route-smoke',
      priority:
        relatedUnit?.riskTier === 'critical'
          ? 'critical'
          : relatedUnit?.riskTier === 'high'
            ? 'high'
            : 'medium',
      routePath: route.path,
      sourceUnitId: relatedUnit?.id,
      sourceFilePath: route.filePath,
      relatedFindingIds,
      steps: [
        { action: 'goto', value: targetUrl, label: `Navigate to ${route.path}` },
        { action: 'assert', selector: 'body', label: 'Verify page renders cleanly' },
      ],
      assertions: [
        { kind: 'visible', target: 'body', description: 'Root document body is visible' },
        { kind: 'no-5xx', description: 'No HTTP 5xx server responses' },
        { kind: 'no-console-error', description: 'No console.error output' },
        { kind: 'no-page-error', description: 'No uncaught runtime exceptions' },
      ],
      playwrightCode,
    };
  });

  const fullPlaywrightSpec = [
    `import { test, expect } from '@playwright/test';`,
    '',
    `// Auto-generated PrismReview PR Test Plan for ${run.pr.title} (${run.id})`,
    ...testCases.flatMap((tc) => ['', tc.playwrightCode]),
    '',
  ].join('\n');

  return {
    id: `plan-${crypto.randomBytes(4).toString('hex')}`,
    runId: run.id,
    repoPath: run.repoPath,
    generatedAt: new Date().toISOString(),
    baseUrl,
    detectedFramework,
    detectedRoutes,
    testCases,
    fullPlaywrightSpec,
  };
}

function buildFallbackSelfHealingReport(run: ReviewRun, specGlob?: string): SelfHealingReport {
  const renamedTestIds = new Map<
    string,
    { nextId: string; templateFile: string; templateLine: number }
  >();

  // Detect removed -> added data-testid pairs within the same diff hunk of HTML/TS templates
  const testIdRe = /\bdata-testid\s*=\s*["']([^"']+)["']/g;
  for (const unit of run.units) {
    for (const file of unit.files) {
      if (!/\.(?:html|tsx|jsx|ts|vue)$/i.test(file.path) || /\.spec\./i.test(file.path)) continue;
      for (const hunk of file.hunks) {
        const removed: string[] = [];
        const added: Array<{ id: string; line: number }> = [];
        for (const dl of hunk.lines) {
          testIdRe.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = testIdRe.exec(dl.content)) !== null) {
            if (dl.type === 'del') removed.push(m[1]);
            else if (dl.type === 'add') added.push({ id: m[1], line: dl.newLineNumber ?? 1 });
          }
        }
        const addedIds = new Set(added.map((a) => a.id));
        const removedOnly = removed.filter((id) => !addedIds.has(id));
        const removedSet = new Set(removed);
        const addedOnly = added.filter((a) => !removedSet.has(a.id));

        const pairCount = Math.min(removedOnly.length, addedOnly.length);
        for (let i = 0; i < pairCount; i++) {
          renamedTestIds.set(removedOnly[i], {
            nextId: addedOnly[i].id,
            templateFile: file.path,
            templateLine: addedOnly[i].line,
          });
        }
      }
    }
  }

  // Collect candidate .spec.ts files from the PR diff and bounded workspace walk
  const specFiles = new Set<string>();
  for (const unit of run.units) {
    for (const f of unit.files) {
      if (/\.(?:spec|e2e-spec|test)\.[jt]sx?$/i.test(f.path)) {
        specFiles.add(f.path);
      }
    }
  }

  const walkForSpecs = (dir: string, depth: number): void => {
    if (depth > 5 || specFiles.size >= 80) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (specFiles.size >= 80) break;
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === 'dist' ||
        entry.name === 'coverage'
      ) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkForSpecs(abs, depth + 1);
      } else if (entry.isFile() && /\.(?:spec|e2e-spec)\.[jt]sx?$/i.test(entry.name)) {
        const rel = path.relative(run.repoPath, abs).split(path.sep).join('/');
        if (!specGlob || rel.includes(specGlob)) {
          specFiles.add(rel);
        }
      }
    }
  };

  if (renamedTestIds.size > 0 && fs.existsSync(run.repoPath)) {
    walkForSpecs(run.repoPath, 0);
  }

  const proposals: SelfHealingProposal[] = [];
  for (const relSpec of specFiles) {
    if (specGlob && !relSpec.includes(specGlob)) continue;
    const absSpec = path.resolve(run.repoPath, relSpec);
    let content: string;
    try {
      content = fs.readFileSync(absSpec, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      for (const [oldId, replacement] of renamedTestIds.entries()) {
        if (!lineText.includes(oldId)) continue;
        const afterLine = lineText.split(oldId).join(replacement.nextId);
        proposals.push({
          id: `heal-${crypto.randomBytes(4).toString('hex')}`,
          specFilePath: relSpec,
          specLine: i + 1,
          originalSelector: `[data-testid="${oldId}"]`,
          healedSelector: `[data-testid="${replacement.nextId}"]`,
          strategy: 'pr-diff-rename',
          confidence: 0.92,
          reason: `Template ${replacement.templateFile}:${replacement.templateLine} renamed data-testid "${oldId}" -> "${replacement.nextId}" in this PR.`,
          sourceTemplateFile: replacement.templateFile,
          sourceTemplateLine: replacement.templateLine,
          beforeSpecLine: lineText,
          afterSpecLine: afterLine,
          canAutoPatch: true,
        });
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    runId: run.id,
    scannedSpecFiles: specFiles.size,
    brokenSelectorsFound: proposals.length,
    proposals,
  };
}

function compactVerificationRunForMcp(
  result: PrRuntimeVerificationRun,
  includeScreenshots: boolean,
): PrRuntimeVerificationRun {
  if (includeScreenshots) return result;
  return {
    ...result,
    results: result.results.map((tc) => ({
      ...tc,
      finalScreenshotDataUrl: undefined,
      steps: tc.steps.map((s) =>
        s.screenshotDataUrl !== undefined
          ? { ...s, screenshotDataUrl: undefined }
          : s,
      ),
    })),
  };
}

function matchesSpecGlobFilter(filePath: string, specGlob: string): boolean {
  const cleaned = specGlob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned) return true;
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (/[*?[\]{}]/.test(cleaned)) {
    const mm = new Minimatch(cleaned, { dot: true, matchBase: !cleaned.includes('/') });
    return mm.match(norm);
  }
  return norm.includes(cleaned);
}

function assertSafeMcpGitRef(ref: string | undefined, fieldName: string): void {
  if (!ref) return;
  if (ref.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(ref)) {
    throw new Error(`Invalid ${fieldName} "${ref}": git ref must not start with "-" or contain whitespace/control characters.`);
  }
}

// ============================================================================
// Tool Execution Dispatch
// ============================================================================

async function executeMcpTool(
  toolName: string,
  rawArgs: unknown,
  extensions?: PrismMcpExtensions,
): Promise<unknown> {
  const args: Record<string, unknown> = isPlainObject(rawArgs) ? rawArgs : {};

  switch (toolName) {
    case 'prism_review_working_tree': {
      const { pipeline } = resolveDbAndPipeline(extensions);
      const repoPath = path.resolve(expandHome(readOptionalString(args, 'repoPath') ?? process.cwd()));
      const rawMode = readOptionalString(args, 'mode');
      const mode: WorkingTreeMode =
        rawMode && VALID_WORKING_TREE_MODES.has(rawMode as WorkingTreeMode)
          ? (rawMode as WorkingTreeMode)
          : 'all';
      const provider = readProvider(args);
      const maxFindings = readOptionalInt(args, 'maxFindings', 1, 100) ?? 25;
      const severityFilter = readSeverityFilter(args);

      const run = await pipeline.runReviewAndWait(
        {
          repoPath,
          workingTreeMode: mode,
          provider,
          smartScope: true,
        },
        (ev) => {
          logStderr(`[review_working_tree] ${ev.percent}% (${ev.stage}) ${ev.message}`);
        },
      );

      return formatReviewRunForAgent(run, { maxFindings, severityFilter });
    }

    case 'prism_review_pr': {
      const { pipeline } = resolveDbAndPipeline(extensions);
      const repoPath = path.resolve(expandHome(readOptionalString(args, 'repoPath') ?? process.cwd()));
      const prNumber = readOptionalInt(args, 'prNumber', 1);
      const baseRef = readOptionalString(args, 'baseRef');
      const headRef = readOptionalString(args, 'headRef');
      assertSafeMcpGitRef(baseRef, 'baseRef');
      assertSafeMcpGitRef(headRef, 'headRef');
      const provider = readProvider(args);
      const maxFindings = readOptionalInt(args, 'maxFindings', 1, 100) ?? 25;
      const severityFilter = readSeverityFilter(args);

      const run = await pipeline.runReviewAndWait(
        {
          repoPath,
          ...(prNumber !== undefined
            ? { prNumber }
            : {
                ...(baseRef ? { baseRef } : {}),
                headRef: headRef ?? 'HEAD',
              }),
          provider,
          smartScope: true,
        },
        (ev) => {
          logStderr(`[review_pr] ${ev.percent}% (${ev.stage}) ${ev.message}`);
        },
      );

      return formatReviewRunForAgent(run, { maxFindings, severityFilter });
    }

    case 'prism_get_archify_diagrams': {
      const run = await resolveReviewRun(args, extensions);
      const bundle = extensions?.buildArchifyBundle
        ? await extensions.buildArchifyBundle(run)
        : buildFallbackArchifyBundle(run);

      const requestedKindsRaw = Array.isArray(args.diagrams) ? args.diagrams : null;
      const requestedKinds = requestedKindsRaw
        ? new Set(
            requestedKindsRaw.filter(
              (k): k is ArchifyDiagramKind =>
                typeof k === 'string' && VALID_DIAGRAM_KINDS.has(k as ArchifyDiagramKind),
            ),
          )
        : null;

      if (!requestedKinds || requestedKinds.size === 0 || requestedKinds.size === 3) {
        return bundle;
      }

      return {
        generatedAt: bundle.generatedAt,
        runId: bundle.runId,
        prTitle: bundle.prTitle,
        repoName: bundle.repoName,
        ...(requestedKinds.has('architecture') ? { architecture: bundle.architecture } : {}),
        ...(requestedKinds.has('sequence') ? { sequence: bundle.sequence } : {}),
        ...(requestedKinds.has('before-after') ? { beforeAfter: bundle.beforeAfter } : {}),
        validation: bundle.validation,
      };
    }

    case 'prism_generate_test_plan': {
      const run = await resolveReviewRun(args, extensions);
      const baseUrl = readOptionalString(args, 'baseUrl') ?? 'http://localhost:4200';
      if (extensions?.generatePrTestPlan) {
        return await extensions.generatePrTestPlan(run, { baseUrl });
      }
      return buildFallbackPrTestPlan(run, baseUrl);
    }

    case 'prism_run_e2e_verify': {
      const run = await resolveReviewRun(args, extensions);
      const baseUrl = readOptionalString(args, 'baseUrl');
      const enableSelfHealing = readOptionalBoolean(args, 'enableSelfHealing') ?? true;
      const includeScreenshots = readOptionalBoolean(args, 'includeScreenshots') ?? false;
      const testCaseIds = Array.isArray(args.testCaseIds)
        ? args.testCaseIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined;

      let viewport: { width: number; height: number } | undefined;
      if (isPlainObject(args.viewport)) {
        const width = readOptionalInt(args.viewport, 'width', 320, 3840);
        const height = readOptionalInt(args.viewport, 'height', 320, 2160);
        if (width !== undefined && height !== undefined) {
          viewport = { width, height };
        }
      }

      const authProfileId = readOptionalString(args, 'authProfileId');
      const prdMarkdown = readOptionalString(args, 'prdMarkdown');
      const includeBackendApi = readOptionalBoolean(args, 'includeBackendApi') ?? false;
      const apiBaseUrl = readOptionalString(args, 'apiBaseUrl');

      const verifyReq: RunPrVerificationRequest = {
        ...(baseUrl ? { baseUrl } : {}),
        ...(testCaseIds && testCaseIds.length > 0 ? { testCaseIds } : {}),
        enableSelfHealing,
        ...(viewport ? { viewport } : {}),
        ...(authProfileId ? { authProfileId } : {}),
        ...(prdMarkdown ? { prdMarkdown } : {}),
        ...(includeBackendApi ? { includeBackendApi } : {}),
        ...(apiBaseUrl ? { apiBaseUrl } : {}),
      };

      const plan = prdMarkdown
        ? await generateIntentDrivenTestPlan(run, {
            baseUrl: baseUrl ?? 'http://localhost:4200',
            prdMarkdown,
            includeRegressionMemory: true,
          })
        : extensions?.generatePrTestPlan
          ? await extensions.generatePrTestPlan(run, { baseUrl: baseUrl ?? 'http://localhost:4200' })
          : buildFallbackPrTestPlan(run, baseUrl ?? 'http://localhost:4200');

      if (extensions?.runPrRuntimeVerification) {
        const verified = await extensions.runPrRuntimeVerification(run, verifyReq, plan);
        cacheMcpVerification(run.id, {
          verification: verified,
          baseUrl,
          prdMarkdown,
        });
        return compactVerificationRunForMcp(verified, includeScreenshots);
      }

      const now = new Date().toISOString();
      const fallbackRun: PrRuntimeVerificationRun = {
        id: `verify-${crypto.randomBytes(4).toString('hex')}`,
        runId: run.id,
        planId: plan.id,
        baseUrl: baseUrl ?? plan.baseUrl,
        startedAt: now,
        completedAt: now,
        durationMs: 0,
        browserInfo: {
          name: 'chromium',
          mode: baseUrl ? 'chromium-live' : 'chromium-sandbox',
        },
        status: 'error',
        totals: {
          total: plan.testCases.length,
          passed: 0,
          healed: 0,
          failed: 0,
          consoleErrors: 0,
          networkErrors: 0,
        },
        results: [],
        agentFeedbackPrompt: [
          `Playwright runtime verifier extension is not wired into this MCP server instance yet.`,
          `Generated ${plan.testCases.length} PR-aware test case(s) for ${plan.detectedRoutes.map((r) => r.path).join(', ')}.`,
          `Run via \`prism mcp\` (with runtime verification enabled) or execute the generated Playwright spec against ${baseUrl ?? plan.baseUrl}.`,
        ].join('\n'),
        error: 'Playwright runtime verifier extension (runPrRuntimeVerification) is not configured.',
      };
      return fallbackRun;
    }

    case 'prism_verify_business_flow': {
      const run = await resolveReviewRun(args, extensions);
      const baseUrl = readOptionalString(args, 'baseUrl');
      const prdMarkdown = readOptionalString(args, 'prdMarkdown');
      const authProfileId = readOptionalString(args, 'authProfileId');
      const includeBackendApi = readOptionalBoolean(args, 'includeBackendApi') ?? true;
      const apiBaseUrl = readOptionalString(args, 'apiBaseUrl');
      const bearerToken = readOptionalString(args, 'bearerToken');
      const enableSelfHealing = readOptionalBoolean(args, 'enableSelfHealing') ?? true;
      const includeScreenshots = readOptionalBoolean(args, 'includeScreenshots') ?? false;

      const plan = await generateIntentDrivenTestPlan(run, {
        baseUrl: baseUrl ?? 'http://localhost:4200',
        prdMarkdown,
        includeRegressionMemory: true,
      });

      const verifyReq: RunPrVerificationRequest = {
        ...(baseUrl ? { baseUrl } : {}),
        enableSelfHealing,
        ...(authProfileId ? { authProfileId } : {}),
        ...(prdMarkdown ? { prdMarkdown } : {}),
        includeBackendApi,
        ...(apiBaseUrl ? { apiBaseUrl } : {}),
        ...(bearerToken ? { bearerToken } : {}),
      };

      if (extensions?.runPrRuntimeVerification) {
        const verified = await extensions.runPrRuntimeVerification(run, verifyReq, plan);
        cacheMcpVerification(run.id, {
          verification: verified,
          baseUrl,
          prdMarkdown,
        });
        return {
          standardizedPrd: plan.standardizedPrd,
          regressionCaseCount: plan.regressionCaseCount ?? 0,
          verification: compactVerificationRunForMcp(verified, includeScreenshots),
        };
      }
      return {
        standardizedPrd: plan.standardizedPrd,
        regressionCaseCount: plan.regressionCaseCount ?? 0,
        testPlan: plan,
        note: 'Playwright runtime verifier extension is not wired; returning intent-driven PrTestPlan.',
      };
    }

    case 'prism_export_playwright_spec': {
      const run = await resolveReviewRun(args, extensions);
      const outputPath = readOptionalString(args, 'outputPath');
      const overwrite = readOptionalBoolean(args, 'overwrite') ?? true;
      const includeApiTests = readOptionalBoolean(args, 'includeApiTests') ?? true;
      const onlyPassedOrHealed = readOptionalBoolean(args, 'onlyPassedOrHealed') ?? false;
      const cached = mcpVerificationCache.get(run.id);
      const baseUrl = readOptionalString(args, 'baseUrl') ?? cached?.baseUrl;
      const prdMarkdown = readOptionalString(args, 'prdMarkdown') ?? cached?.prdMarkdown;
      const plan = await generateIntentDrivenTestPlan(run, {
        ...(baseUrl ? { baseUrl } : {}),
        ...(prdMarkdown ? { prdMarkdown } : {}),
        includeRegressionMemory: true,
      });
      return await exportPlaywrightSpecToRepo(run, plan, {
        outputPath,
        overwrite,
        includeApiTests,
        onlyPassedOrHealed,
        ...(baseUrl ? { baseUrl } : {}),
        verification: cached?.verification ?? null,
        apiReport: cached?.verification?.apiReport ?? null,
      });
    }

    case 'prism_self_heal_selectors': {
      const run = await resolveReviewRun(args, extensions);
      const specGlob = readOptionalString(args, 'specGlob');
      if (extensions?.analyzeSelfHealing) {
        const report = await extensions.analyzeSelfHealing(run, specGlob ? { specGlob } : undefined);
        if (!specGlob) return report;
        const filtered = report.proposals.filter((p) => matchesSpecGlobFilter(p.specFilePath, specGlob));
        return {
          ...report,
          brokenSelectorsFound: filtered.length,
          proposals: filtered,
        };
      }
      return buildFallbackSelfHealingReport(run, specGlob);
    }

    case 'prism_apply_local_fix': {
      const undoPatchId = readOptionalString(args, 'undoPatchId');
      if (undoPatchId) {
        const force = readOptionalBoolean(args, 'forceUndo') ?? false;
        const reverted = await undoLocalPatch(undoPatchId, { force });
        return {
          action: 'undo',
          ...reverted,
        };
      }

      const runId = readOptionalString(args, 'runId');
      const findingId = readOptionalString(args, 'findingId');
      if (!runId || !findingId) {
        throw new Error(
          'Both runId and findingId are required to apply a local fix (or pass undoPatchId to revert a patch).',
        );
      }

      const { db } = resolveDbAndPipeline(extensions);
      const run = db.getRun(runId);
      if (!run) {
        throw new Error(`Review run "${runId}" was not found.`);
      }

      const finding: Finding | undefined = run.findings.find((f) => f.id === findingId);
      if (!finding) {
        throw new Error(`Finding "${findingId}" was not found in review run "${runId}".`);
      }

      const rules = loadEffectiveRules(run.repoPath);
      const rule = rules.find((r) => r.id === finding.ruleId);
      const suggestedCodeOverride = readOptionalString(args, 'suggestedCode');
      const markAccepted = readOptionalBoolean(args, 'markAccepted') ?? true;

      const patch = await applyFindingFixToLocalFile({
        repoPath: run.repoPath,
        finding,
        rule,
        suggestedCodeOverride,
      });

      let updatedFinding: Finding | null = null;
      if (markAccepted) {
        updatedFinding = db.updateFindingDecision(runId, findingId, { decision: 'accepted' });
      }

      return {
        action: 'apply',
        patch,
        findingId: finding.id,
        decision: updatedFinding?.decision ?? finding.decision,
        undoHint: `To safely revert this file edit, call prism_apply_local_fix with undoPatchId="${patch.patchId}".`,
      };
    }

    default:
      throw new Error(
        `Unknown tool "${toolName}". Available tools: ${PRISM_MCP_TOOLS.map((t) => t.name).join(', ')}`,
      );
  }
}

// ============================================================================
// Pure JSON-RPC 2.0 / MCP Request Handler
// ============================================================================

function makeJsonRpcSuccess(id: string | number | null, result: unknown): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function makeJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function makeToolErrorResult(message: string): McpToolCallResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

function makeToolSuccessResult(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

const MCP_TOOL_DEFINITION_MAP = new Map<string, McpToolSchema>(
  MCP_TOOL_DEFINITIONS.map((def) => [def.name, def]),
);

function validateToolArgumentsAgainstSchema(
  schema: McpToolSchema['inputSchema'],
  rawArgs: unknown,
): string | null {
  if (rawArgs === undefined) {
    if (schema.required && schema.required.length > 0) {
      return `Missing required argument(s): ${schema.required.join(', ')}`;
    }
    return null;
  }
  if (!isPlainObject(rawArgs)) {
    return 'Tool arguments must be a JSON object';
  }

  const props = schema.properties as Record<
    string,
    {
      type?: string;
      enum?: unknown[];
      minimum?: number;
      maximum?: number;
      items?: { type?: string; enum?: unknown[] };
      properties?: Record<string, { type?: string; minimum?: number; maximum?: number }>;
      required?: string[];
    }
  >;

  if (schema.required) {
    for (const reqKey of schema.required) {
      const val = rawArgs[reqKey];
      if (val === undefined || val === null || (typeof val === 'string' && val.trim().length === 0)) {
        return `Missing required argument "${reqKey}"`;
      }
    }
  }

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(rawArgs)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        return `Unknown argument "${key}"`;
      }
    }
  }

  for (const [key, val] of Object.entries(rawArgs)) {
    if (val === undefined) continue;
    const prop = props[key];
    if (!prop) continue;

    if (prop.type === 'string') {
      if (typeof val !== 'string') return `Argument "${key}" must be a string`;
      if (prop.enum && !prop.enum.includes(val)) {
        return `Argument "${key}" must be one of: ${prop.enum.join(', ')}`;
      }
    } else if (prop.type === 'boolean') {
      if (typeof val !== 'boolean') return `Argument "${key}" must be a boolean`;
    } else if (prop.type === 'integer') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        return `Argument "${key}" must be an integer`;
      }
      if (prop.minimum !== undefined && val < prop.minimum) {
        return `Argument "${key}" must be >= ${prop.minimum}`;
      }
      if (prop.maximum !== undefined && val > prop.maximum) {
        return `Argument "${key}" must be <= ${prop.maximum}`;
      }
    } else if (prop.type === 'array') {
      if (!Array.isArray(val)) return `Argument "${key}" must be an array`;
      if (prop.items) {
        for (const item of val) {
          if (prop.items.type === 'string' && typeof item !== 'string') {
            return `Items of "${key}" must be strings`;
          }
          if (prop.items.enum && !prop.items.enum.includes(item)) {
            return `Items of "${key}" must be one of: ${prop.items.enum.join(', ')}`;
          }
        }
      }
    } else if (prop.type === 'object') {
      if (!isPlainObject(val)) return `Argument "${key}" must be an object`;
      if (prop.required) {
        for (const subReq of prop.required) {
          if (val[subReq] === undefined || val[subReq] === null) {
            return `Argument "${key}.${subReq}" is required`;
          }
        }
      }
      if (prop.properties) {
        for (const [subKey, subProp] of Object.entries(prop.properties)) {
          const subVal = val[subKey];
          if (subVal === undefined) continue;
          if (subProp.type === 'integer') {
            if (typeof subVal !== 'number' || !Number.isInteger(subVal)) {
              return `Argument "${key}.${subKey}" must be an integer`;
            }
            if (subProp.minimum !== undefined && subVal < subProp.minimum) {
              return `Argument "${key}.${subKey}" must be >= ${subProp.minimum}`;
            }
            if (subProp.maximum !== undefined && subVal > subProp.maximum) {
              return `Argument "${key}.${subKey}" must be <= ${subProp.maximum}`;
            }
          }
        }
      }
    }
  }

  return null;
}

export async function handleMcpJsonRpcRequest(
  msg: unknown,
  extensions?: PrismMcpExtensions,
): Promise<unknown | null> {
  // Support JSON-RPC 2.0 batch requests
  if (Array.isArray(msg)) {
    if (msg.length === 0) {
      return makeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request: empty batch');
    }
    const responses: unknown[] = [];
    for (const item of msg) {
      const res = await handleMcpJsonRpcRequest(item, extensions);
      if (res !== null) {
        responses.push(res);
      }
    }
    return responses.length > 0 ? responses : null;
  }

  if (!isPlainObject(msg)) {
    return makeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request: expected JSON object');
  }

  const req = msg as JsonRpcRequest;
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined;
  const isValidId =
    !hasId ||
    typeof req.id === 'string' ||
    (typeof req.id === 'number' && Number.isFinite(req.id)) ||
    req.id === null;

  if (!isValidId) {
    return makeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request: id must be string, number, or null');
  }

  const id: string | number | null =
    typeof req.id === 'string' || typeof req.id === 'number' || req.id === null ? req.id : null;

  if (req.jsonrpc !== '2.0') {
    return makeJsonRpcError(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
  }

  if (typeof req.method !== 'string' || req.method.trim().length === 0) {
    return makeJsonRpcError(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request: missing method');
  }

  const method = req.method;

  // Notifications must never emit a response
  if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
    return null;
  }

  // If this is any other notification without an id, do not return a response
  if (!hasId) {
    return null;
  }

  switch (method) {
    case 'initialize': {
      return makeJsonRpcSuccess(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: MCP_SERVER_NAME,
          version: MCP_SERVER_VERSION,
        },
      });
    }

    case 'ping': {
      return makeJsonRpcSuccess(id, {});
    }

    case 'tools/list': {
      return makeJsonRpcSuccess(id, {
        tools: MCP_TOOL_DEFINITIONS,
      });
    }

    case 'tools/call': {
      if (!isPlainObject(req.params)) {
        return makeJsonRpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: expected object');
      }
      const toolName = typeof req.params.name === 'string' ? req.params.name.trim() : '';
      if (!toolName) {
        return makeJsonRpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: missing tool name');
      }

      const toolDef = MCP_TOOL_DEFINITION_MAP.get(toolName);
      if (!toolDef) {
        return makeJsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          `Unknown tool "${toolName}". Available tools: ${PRISM_MCP_TOOLS.map((t) => t.name).join(', ')}`,
        );
      }

      const validationError = validateToolArgumentsAgainstSchema(
        toolDef.inputSchema,
        req.params.arguments,
      );
      if (validationError) {
        return makeJsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          `Invalid arguments for tool "${toolName}": ${validationError}`,
        );
      }

      try {
        const result = await executeMcpTool(toolName, req.params.arguments, extensions);
        return makeJsonRpcSuccess(id, makeToolSuccessResult(result));
      } catch (err) {
        const errMessage = err instanceof Error ? err.message : String(err);
        logStderr(`Tool "${toolName}" failed: ${errMessage}`);
        return makeJsonRpcSuccess(
          id,
          makeToolErrorResult(`Error executing ${toolName}: ${errMessage}`),
        );
      }
    }

    default: {
      return makeJsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }
}

// ============================================================================
// Stdio Transport (NDJSON + LSP Content-Length Framing, 100% Clean stdout)
// ============================================================================

type McpFramingMode = 'ndjson' | 'content-length';

const MAX_MCP_MESSAGE_BYTES = 16 * 1024 * 1024; // 16MB hard cap against OOM DoS
const HEADER_DELIMITER_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const HEADER_DELIMITER_LF = Buffer.from('\n\n', 'ascii');

function trimLeadingAsciiWhitespace(buf: Buffer): Buffer {
  let offset = 0;
  while (offset < buf.length) {
    const b = buf[offset];
    if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
      offset++;
    } else {
      break;
    }
  }
  return offset > 0 ? buf.subarray(offset) : buf;
}

function formatConsoleArgSafe(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  try {
    return util.inspect(arg, { depth: 3, breakLength: Infinity });
  } catch {
    return String(arg);
  }
}

function redirectConsoleToStderr(): void {
  const writeArgs = (level: string, args: unknown[]): void => {
    const text = args.map((a) => formatConsoleArgSafe(a)).join(' ');
    logStderr(`[${level}] ${text}`);
  };
  console.log = (...args: unknown[]) => writeArgs('log', args);
  console.info = (...args: unknown[]) => writeArgs('info', args);
  console.debug = (...args: unknown[]) => writeArgs('debug', args);
  console.warn = (...args: unknown[]) => writeArgs('warn', args);
}

function writeProtocolResponse(payload: unknown, framing: McpFramingMode = 'ndjson'): void {
  try {
    const json = JSON.stringify(payload);
    if (framing === 'content-length') {
      const byteLength = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  } catch (err) {
    logStderr(`Failed writing JSON-RPC response: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function startPrismMcpStdioServer(extensions?: PrismMcpExtensions): void {
  // Ensure no accidental console.log from any dependency can ever pollute stdout
  redirectConsoleToStderr();

  let buffer: Buffer = Buffer.alloc(0);
  let lastDetectedFraming: McpFramingMode = 'ndjson';
  let dispatchQueue: Promise<void> = Promise.resolve();

  const enqueuePayload = (rawJson: string, framing: McpFramingMode): void => {
    lastDetectedFraming = framing;
    dispatchQueue = dispatchQueue
      .then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawJson);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          writeProtocolResponse(
            makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, `Parse error: ${msg}`),
            framing,
          );
          return;
        }

        try {
          const response = await handleMcpJsonRpcRequest(parsed, extensions);
          if (response !== null) {
            writeProtocolResponse(response, framing);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logStderr(`Unhandled MCP dispatch error: ${msg}`);
          const fallbackId =
            isPlainObject(parsed) &&
            (typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null)
              ? parsed.id
              : null;
          writeProtocolResponse(makeJsonRpcError(fallbackId, JSON_RPC_INTERNAL_ERROR, msg), framing);
        }
      })
      .catch((err) => {
        logStderr(`MCP queue error: ${err instanceof Error ? err.message : String(err)}`);
      });
  };

  const drainBuffer = (isEof: boolean): void => {
    while (buffer.length > 0) {
      buffer = trimLeadingAsciiWhitespace(buffer);
      if (buffer.length === 0) break;

      const firstByte = buffer[0];

      // 1. Newline-delimited JSON (starts with '{' or '[')
      if (firstByte === 0x7b || firstByte === 0x5b) {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          if (isEof) {
            const raw = buffer.toString('utf8').trim();
            buffer = Buffer.alloc(0);
            if (raw.length > 0) enqueuePayload(raw, 'ndjson');
          }
          break;
        }
        const lineStr = buffer.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (lineStr.length > 0) {
          enqueuePayload(lineStr, 'ndjson');
        }
        continue;
      }

      // 2. LSP-style Content-Length framed messages
      const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii').toLowerCase();
      const looksLikeHeader =
        preview.startsWith('content-length') ||
        preview.startsWith('content-type') ||
        'content-length:'.startsWith(preview) ||
        'content-type:'.startsWith(preview);

      if (looksLikeHeader) {
        const crlfIdx = buffer.indexOf(HEADER_DELIMITER_CRLF);
        const lfIdx = buffer.indexOf(HEADER_DELIMITER_LF);

        let sepIdx = -1;
        let sepLen = 0;
        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
          sepIdx = crlfIdx;
          sepLen = 4;
        } else if (lfIdx !== -1) {
          sepIdx = lfIdx;
          sepLen = 2;
        }

        if (sepIdx === -1) {
          if (isEof) {
            buffer = Buffer.alloc(0);
            writeProtocolResponse(
              makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error: incomplete MCP header'),
              'content-length',
            );
          }
          break;
        }

        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const lengthMatch = headerText.match(/content-length\s*:\s*(\d+)/i);
        if (!lengthMatch) {
          buffer = buffer.subarray(sepIdx + sepLen);
          writeProtocolResponse(
            makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error: missing Content-Length header'),
            'content-length',
          );
          continue;
        }

        const contentLength = Number.parseInt(lengthMatch[1], 10);
        if (!Number.isFinite(contentLength) || contentLength < 0) {
          buffer = buffer.subarray(sepIdx + sepLen);
          writeProtocolResponse(
            makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error: invalid Content-Length value'),
            'content-length',
          );
          continue;
        }
        if (contentLength > MAX_MCP_MESSAGE_BYTES) {
          buffer = Buffer.alloc(0);
          writeProtocolResponse(
            makeJsonRpcError(
              null,
              JSON_RPC_PARSE_ERROR,
              `Parse error: Content-Length (${contentLength} bytes) exceeds 16MB maximum limit`,
            ),
            'content-length',
          );
          break;
        }

        const bodyStart = sepIdx + sepLen;
        const bodyEnd = bodyStart + contentLength;
        if (buffer.length < bodyEnd) {
          if (isEof) {
            buffer = Buffer.alloc(0);
            writeProtocolResponse(
              makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error: truncated framed payload'),
              'content-length',
            );
          }
          break;
        }

        const bodyStr = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
        buffer = buffer.subarray(bodyEnd);
        enqueuePayload(bodyStr, 'content-length');
        continue;
      }

      // 3. Malformed line — consume up to newline and emit Parse Error without crashing
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (isEof) {
          buffer = Buffer.alloc(0);
          writeProtocolResponse(
            makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error: unexpected input'),
            lastDetectedFraming,
          );
        }
        break;
      }

      buffer = buffer.subarray(nlIdx + 1);
      writeProtocolResponse(
        makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error: expected JSON-RPC object'),
        lastDetectedFraming,
      );
    }
  };

  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') {
      logStderr(`stdout error: ${err.message}`);
    }
  });

  process.stdin.on('error', (err) => {
    logStderr(`stdin error: ${err.message}`);
  });

  process.stdin.on('data', (chunk: Buffer | string) => {
    const chunkBuf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buffer.length + chunkBuf.length > MAX_MCP_MESSAGE_BYTES) {
      buffer = Buffer.alloc(0);
      writeProtocolResponse(
        makeJsonRpcError(
          null,
          JSON_RPC_PARSE_ERROR,
          `Parse error: incoming stdin message buffer exceeded 16MB maximum limit`,
        ),
        lastDetectedFraming,
      );
      return;
    }
    buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf]);
    drainBuffer(false);
  });

  process.stdin.on('end', () => {
    drainBuffer(true);
    logStderr('stdin closed; finishing pending MCP requests.');
    void dispatchQueue.finally(() => {
      if (!extensions?.db) {
        closeDb();
      }
    });
  });

  process.stdin.resume();
  logStderr(
    `PrismReview MCP Server v${MCP_SERVER_VERSION} ready on stdio (protocol ${MCP_PROTOCOL_VERSION}, ${PRISM_MCP_TOOLS.length} tools).`,
  );
}
