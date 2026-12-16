import {
  evaluateMergeReadiness,
  type AiSlopRadarReport,
  type AngularUnit,
  type BlastRadiusCaller,
  type Finding,
  type PrWalkthroughBundle,
  type PrWalkthroughChapter,
  type ReviewRun,
  type RiskTier,
} from '@prism/shared';
import { analyzeAiSlopRadar } from './ai-slop-radar.js';

export interface BuildPrWalkthroughOptions {
  slopRadar?: AiSlopRadarReport;
}

const RISK_ORDER: Record<RiskTier, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  noise: 4,
};

const SEVERITY_ORDER: Record<Finding['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Serializes data safely for embedding inside a `<script>` tag by escaping
 * `<`, `>`, `&`, and JS line-separator characters to guarantee zero XSS.
 */
function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function fileBasename(filePath: string): string {
  const norm = normalizePath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

const ARROW_CHAIN_RE =
  /([A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]+(?:\s*(?:->|→)\s*[A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]+)+)/g;
const BACKTICK_ARROW_CHAIN_RE = /`([^`\n]*(?:->|→)[^`\n]*)`/g;
const CODE_EXT_STRIP_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

function canonicalizeCycleKey(nodes: string[]): string | null {
  if (nodes.length < 2) return null;
  let minIdx = 0;
  for (let i = 1; i < nodes.length; i++) {
    if (nodes[i] < nodes[minIdx]) {
      minIdx = i;
    }
  }
  return [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)].join('->');
}

function extractCanonicalCycleKeyFromFinding(finding: Finding): string | null {
  const sources = [finding.message, finding.title, finding.codeSnippet ?? ''];
  const tryChain = (rawChain: string): string | null => {
    const parts = rawChain
      .split(/\s*(?:->|→)\s*/)
      .map((p) => {
        const clean = normalizePath(p.replace(/^['"`]+|['"`.,;:)]+$/g, '')).toLowerCase();
        const base = fileBasename(clean) || clean;
        return base.replace(CODE_EXT_STRIP_RE, '');
      })
      .filter(Boolean);
    if (parts.length < 2) return null;
    if (parts.length >= 3 && parts[0] === parts[parts.length - 1]) {
      parts.pop();
    }
    const deduped: string[] = [];
    for (const tok of parts) {
      if (deduped[deduped.length - 1] !== tok) deduped.push(tok);
    }
    return canonicalizeCycleKey(deduped);
  };

  for (const text of sources) {
    if (!text) continue;
    BACKTICK_ARROW_CHAIN_RE.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = BACKTICK_ARROW_CHAIN_RE.exec(text)) !== null) {
      const key = tryChain(bm[1]);
      if (key) return key;
    }
    ARROW_CHAIN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ARROW_CHAIN_RE.exec(text)) !== null) {
      const key = tryChain(m[1]);
      if (key) return key;
    }
  }
  return null;
}

function dedupeCircularFindingsByCycle(findings: Finding[]): Finding[] {
  const seenKeys = new Set<string>();
  const unique: Finding[] = [];
  for (const f of findings) {
    const key = extractCanonicalCycleKeyFromFinding(f) ?? `finding:${f.id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    unique.push(f);
  }
  return unique;
}

/**
 * Counts distinct circular cycles in an ArchitectureGraph without conflating raw circular edges
 * (e.g. a single 3-node cycle A->B->C->A has 3 edges but only 1 distinct cycle — K5-P2-14).
 */
function countDistinctCircularCyclesFromGraph(
  graph: ReviewRun['architectureGraph'],
): number {
  if (!graph) return 0;
  const statsExt = graph.stats as NonNullable<ReviewRun['architectureGraph']>['stats'] & {
    circularCycleCount?: number;
  };
  if (typeof statsExt.circularCycleCount === 'number' && Number.isFinite(statsExt.circularCycleCount)) {
    return Math.max(0, Math.floor(statsExt.circularCycleCount));
  }

  const circularEdges = (graph.edges ?? []).filter((e) => e.kind === 'circular');
  if (circularEdges.length === 0) {
    return statsExt.circularEdgeCount > 0 ? 1 : 0;
  }

  // Build directed adjacency and compute distinct elementary cycles via Tarjan SCC
  const adj = new Map<string, Set<string>>();
  const nodesSet = new Set<string>();
  const addDir = (u: string, v: string): void => {
    if (u === v) return;
    nodesSet.add(u);
    nodesSet.add(v);
    let s = adj.get(u);
    if (!s) {
      s = new Set<string>();
      adj.set(u, s);
    }
    s.add(v);
  };

  for (const e of circularEdges) {
    addDir(e.source, e.target);
    if (e.bidirectional) {
      addDir(e.target, e.source);
    }
  }

  const nodeIds = Array.from(nodesSet).sort();
  let idxCounter = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, idxCounter);
    lowlink.set(v, idxCounter);
    idxCounter++;
    stack.push(v);
    onStack.add(v);
    for (const w of Array.from(adj.get(v) ?? []).sort()) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length >= 2) sccs.push(scc.sort());
    }
  };

  for (const id of nodeIds) {
    if (!indices.has(id)) strongConnect(id);
  }

  const distinctCycles = new Set<string>();
  for (const scc of sccs) {
    const sccSet = new Set(scc);
    let foundInScc = 0;
    for (let startIdx = 0; startIdx < scc.length && distinctCycles.size < 32; startIdx++) {
      const start = scc[startIdx];
      const allowed = new Set(scc.slice(startIdx));
      const pathStack = [start];
      const visited = new Set([start]);
      let steps = 0;
      const dfs = (curr: string): void => {
        if (distinctCycles.size >= 32 || steps >= 300) return;
        steps++;
        for (const next of Array.from(adj.get(curr) ?? []).sort()) {
          if (!sccSet.has(next) || !allowed.has(next)) continue;
          if (next === start && pathStack.length >= 2) {
            const key = canonicalizeCycleKey(pathStack);
            if (key) {
              distinctCycles.add(key);
              foundInScc++;
            }
          } else if (!visited.has(next) && pathStack.length < 8) {
            visited.add(next);
            pathStack.push(next);
            dfs(next);
            pathStack.pop();
            visited.delete(next);
          }
        }
      };
      dfs(start);
    }
    if (foundInScc === 0) {
      const fallback = canonicalizeCycleKey(scc);
      if (fallback) distinctCycles.add(fallback);
    }
  }

  if (distinctCycles.size > 0) {
    return distinctCycles.size;
  }

  // Fallback for open circular edge chains (e.g. external/omitted partner node): count connected components
  const undirected = new Map<string, Set<string>>();
  for (const e of circularEdges) {
    if (!undirected.has(e.source)) undirected.set(e.source, new Set());
    if (!undirected.has(e.target)) undirected.set(e.target, new Set());
    undirected.get(e.source)!.add(e.target);
    undirected.get(e.target)!.add(e.source);
  }
  const seenComp = new Set<string>();
  let components = 0;
  for (const id of undirected.keys()) {
    if (seenComp.has(id)) continue;
    components++;
    const queue = [id];
    seenComp.add(id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nxt of undirected.get(cur) ?? []) {
        if (!seenComp.has(nxt)) {
          seenComp.add(nxt);
          queue.push(nxt);
        }
      }
    }
  }
  return Math.max(1, components);
}

interface DetectedRouteInfo {
  routePath: string;
  filePath: string;
  unitId: string;
  source: 'route-file' | 'feature-ui' | 'api-call';
}

const SPEC_OR_TEST_FILE_RE = /\.(?:spec|test|e2e-spec|e2e\.spec)\.[cm]?[jt]sx?$/i;
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests|e2e)\//i;

function extractAffectedRoutes(run: ReviewRun, activeUnits: AngularUnit[]): DetectedRouteInfo[] {
  const routes = new Map<string, DetectedRouteInfo>();

  for (const unit of activeUnits) {
    for (const file of unit.files) {
      if (file.isNoise) continue;
      const norm = normalizePath(file.path);

      // Never fabricate UI/app routes from test/spec files
      if (file.role === 'spec' || SPEC_OR_TEST_FILE_RE.test(norm) || TEST_DIR_RE.test(norm)) {
        continue;
      }

      // 1. Parse explicit path: '...' literals in route/routing files
      if (file.role === 'route' || /(?:routes?|routing)\.[cm]?[jt]sx?$/i.test(norm)) {
        const text =
          file.newContent ??
          file.hunks
            .flatMap((h) => h.lines.filter((l) => l.type !== 'del').map((l) => l.content))
            .join('\n');
        const pathRe = /\bpath\s*:\s*['"`]([^'"`]{1,80})['"`]/g;
        let m: RegExpExecArray | null;
        while ((m = pathRe.exec(text)) !== null) {
          const raw = m[1].trim();
          if (!raw || raw === '**') continue;
          const routePath = raw.startsWith('/') ? raw : `/${raw}`;
          if (!routes.has(routePath)) {
            routes.set(routePath, {
              routePath,
              filePath: file.path,
              unitId: unit.id,
              source: 'route-file',
            });
          }
        }
      }

      // 2. Infer Next.js / React / Angular feature routes from component paths
      const nextAppMatch = norm.match(/(?:^|\/)app\/(.+?)\/page\.[jt]sx?$/i);
      if (nextAppMatch) {
        const cleaned = nextAppMatch[1].replace(/\([^)]+\)\//g, '');
        const routePath = `/${cleaned}`;
        if (!routes.has(routePath)) {
          routes.set(routePath, {
            routePath,
            filePath: file.path,
            unitId: unit.id,
            source: 'feature-ui',
          });
        }
        continue;
      }

      const featureMatch = norm.match(
        /(?:^|\/)(?:features|pages|views|modules)\/([a-zA-Z0-9_-]+)\//i,
      );
      if (
        featureMatch &&
        (file.role === 'component-ts' ||
          file.role === 'component-html' ||
          file.role === 'component-scss' ||
          /\.(?:component|page|view)\.(?:[jt]sx?|html)$/i.test(norm))
      ) {
        const routePath = `/${featureMatch[1].toLowerCase()}`;
        if (!routes.has(routePath)) {
          routes.set(routePath, {
            routePath,
            filePath: file.path,
            unitId: unit.id,
            source: 'feature-ui',
          });
        }
      }
    }
  }

  return Array.from(routes.values()).slice(0, 8);
}

function verdictLabelVi(rec: PrWalkthroughBundle['mergeRecommendation']): string {
  switch (rec) {
    case 'ready':
      return 'Sẵn sàng Merge';
    case 'review-carefully':
      return 'Cần Review Kỹ';
    case 'block':
      return 'Chặn Merge';
  }
}

function slopVerdictLabelVi(verdict: AiSlopRadarReport['verdict']): string {
  switch (verdict) {
    case 'human-clean':
      return 'Sạch (Human-clean)';
    case 'mixed-ai':
      return 'Pha trộn AI';
    case 'high-ai-slop':
      return 'Cảnh báo AI Slop cao';
  }
}

function buildSlackMarkdown(
  run: ReviewRun,
  bundle: Omit<PrWalkthroughBundle, 'slackMarkdown' | 'standaloneHtml'>,
  slopRadar: AiSlopRadarReport,
  meta: {
    totalFiles: number;
    logicalUnits: number;
    noiseCollapsed: number;
    healthScore: number;
    criticalCount: number;
    highCount: number;
    externalBlastCount: number;
    brokenExternalCount: number;
  },
): string {
  const verdictEmoji =
    bundle.mergeRecommendation === 'block'
      ? '🛑'
      : bundle.mergeRecommendation === 'review-carefully'
        ? '⚠️'
        : '✅';
  const prPrefix = run.pr.number ? `#${run.pr.number} ` : '';

  const lines: string[] = [
    `${verdictEmoji} **PrismReview 60s PR Walkthrough — ${prPrefix}${run.pr.title}**`,
    `> Repo: \`${run.repoName}\` · Branch: \`${run.pr.headRef} → ${run.pr.baseRef}\` · Author: \`@${run.pr.author}\``,
    '',
    `**Verdict:** ${verdictLabelVi(bundle.mergeRecommendation)} | **Health:** \`${meta.healthScore}/100\` | **AI Slop:** \`${slopRadar.overallSlopScore}/100\` (${slopVerdictLabelVi(slopRadar.verdict)})`,
    `**Scope:** ${meta.totalFiles} files → ${meta.logicalUnits} nhóm logic (${meta.noiseCollapsed} nhiễu đã gộp) · \`+${run.summary.totalAdditions} / -${run.summary.totalDeletions}\``,
    `**Risk Signals:** ${meta.criticalCount} Critical · ${meta.highCount} High · ${meta.externalBlastCount} External Blast (${meta.brokenExternalCount} gãy tsc)`,
    '',
    '### 🎬 Tóm tắt 5 chương (60 giây)',
  ];

  for (const ch of bundle.chapters) {
    lines.push(
      `${ch.index}. **${ch.title}** (${ch.durationSeconds}s) — ${ch.narration}`,
    );
  }

  const riskChapter = bundle.chapters.find((c) => c.kind === 'critical-risks');
  if (riskChapter && riskChapter.highlights.length > 0) {
    lines.push('', '### 🚨 Điểm nóng cần chú ý');
    for (const h of riskChapter.highlights.slice(0, 5)) {
      const loc = h.filePath ? ` (\`${h.filePath}${h.line ? `:${h.line}` : ''}\`)` : '';
      const badge = h.badge ? `[${h.badge}] ` : '';
      lines.push(`- ${badge}**${h.title}**${loc} — ${h.detail}`);
    }
  }

  if (bundle.qaChecklist.length > 0) {
    lines.push('', '### ✅ Checklist QA & Tech Lead trước khi Merge');
    for (const item of bundle.qaChecklist) {
      const tag = item.priority === 'must' ? '**[BẮT BUỘC]**' : '**[NÊN KIỂM]**';
      const ref = item.routePath
        ? ` · Route \`${item.routePath}\``
        : item.filePath
          ? ` · \`${item.filePath}\``
          : '';
      lines.push(`- [ ] ${tag} ${item.label}${ref}`);
    }
  }

  lines.push('', '_Generated deterministically by PrismReview · 0đ local AST & Architecture Engine_');
  return lines.join('\n');
}

function buildStandaloneHtml(
  run: ReviewRun,
  bundle: Omit<PrWalkthroughBundle, 'standaloneHtml'>,
  slopRadar: AiSlopRadarReport,
): string {
  const safePrTitle = escapeHtml(
    run.pr.number ? `#${run.pr.number} ${run.pr.title}` : run.pr.title,
  );
  const safeRepoName = escapeHtml(run.repoName);
  const safeAuthor = escapeHtml(run.pr.author);
  const safeBranch = escapeHtml(`${run.pr.headRef} → ${run.pr.baseRef}`);
  const safeSummary = escapeHtml(bundle.executiveSummary);
  const safeVerdict = escapeHtml(verdictLabelVi(bundle.mergeRecommendation));
  const safeSlopLabel = escapeHtml(slopVerdictLabelVi(slopRadar.verdict));

  const verdictClass =
    bundle.mergeRecommendation === 'block'
      ? 'badge-danger'
      : bundle.mergeRecommendation === 'review-carefully'
        ? 'badge-warn'
        : 'badge-good';

  const payload = {
    prTitle: run.pr.number ? `#${run.pr.number} ${run.pr.title}` : run.pr.title,
    repoName: run.repoName,
    totalDurationSeconds: bundle.totalDurationSeconds,
    chapters: bundle.chapters,
    qaChecklist: bundle.qaChecklist,
    slackMarkdown: bundle.slackMarkdown,
    slopRadar: {
      overallSlopScore: slopRadar.overallSlopScore,
      verdict: slopRadar.verdict,
      summary: slopRadar.summary,
      stats: slopRadar.stats,
    },
  };

  const embeddedJson = safeJsonForScript(payload);

  // Render initial SSR fallback HTML for chapter 1 & checklist (fully escaped!)
  const firstChapter = bundle.chapters[0];
  const initialChapterTitle = escapeHtml(firstChapter?.title ?? 'PR Walkthrough');
  const initialChapterNarration = escapeHtml(firstChapter?.narration ?? '');

  return `<!DOCTYPE html>
<html lang="vi" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PrismReview 60s Walkthrough — ${safePrTitle}</title>
  <style>
    :root {
      --bg: #08090d;
      --elevated: #0e1017;
      --surface: #151822;
      --surface-2: #1d2130;
      --text: #f1f3f9;
      --text-2: #a1a8be;
      --muted: #8690a8;
      --border: rgba(255, 255, 255, 0.08);
      --accent: #8b5cf6;
      --cyan: #22d3ee;
      --good: #34d399;
      --good-bg: rgba(16, 185, 129, 0.14);
      --warn: #fbbf24;
      --warn-bg: rgba(245, 158, 11, 0.15);
      --danger: #fb7185;
      --danger-bg: rgba(244, 63, 94, 0.16);
      --shadow: 0 20px 50px -16px rgba(0, 0, 0, 0.65);
    }
    html[data-theme="light"] {
      --bg: #f1f3f8;
      --elevated: #e7eaf2;
      --surface: #ffffff;
      --surface-2: #eef1f8;
      --text: #0f172a;
      --text-2: #475569;
      --muted: #64748b;
      --border: rgba(15, 23, 42, 0.09);
      --accent: #7c3aed;
      --cyan: #0891b2;
      --good: #047857;
      --good-bg: rgba(16, 185, 129, 0.13);
      --warn: #b45309;
      --warn-bg: rgba(245, 158, 11, 0.14);
      --danger: #be123c;
      --danger-bg: rgba(244, 63, 94, 0.13);
      --shadow: 0 18px 42px -18px rgba(15, 23, 42, 0.18);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", sans-serif;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      max-width: 960px;
      margin: 0 auto;
      padding: 28px 20px 56px;
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      padding: 20px 22px;
      border-radius: 18px;
      background: var(--surface);
      border: 1px solid var(--border);
      box-shadow: var(--shadow);
    }
    .title {
      margin: 0;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: -0.015em;
    }
    .meta {
      margin-top: 6px;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .badges {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }
    .badge-good { background: var(--good-bg); color: var(--good); }
    .badge-warn { background: var(--warn-bg); color: var(--warn); }
    .badge-danger { background: var(--danger-bg); color: var(--danger); }
    .badge-neutral { background: var(--surface-2); color: var(--text-2); }
    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      border-radius: 10px;
      padding: 7px 12px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      transition: transform 120ms ease, opacity 120ms ease, background 120ms ease;
    }
    .btn:hover { opacity: 0.9; }
    .btn:active { transform: scale(0.98); }
    .btn-primary {
      border-color: transparent;
      background: linear-gradient(135deg, #7c3aed 0%, #6366f1 55%, #06b6d4 100%);
      color: #ffffff;
    }
    .player-bar {
      margin-top: 16px;
      padding: 14px 18px;
      border-radius: 16px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }
    .control-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .timer {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px;
      font-weight: 700;
      color: var(--text-2);
      font-variant-numeric: tabular-nums;
    }
    .progress-track {
      margin-top: 12px;
      height: 6px;
      border-radius: 999px;
      background: var(--surface-2);
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, var(--accent), var(--cyan));
      transition: width 120ms linear;
    }
    .pills {
      margin-top: 12px;
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 8px;
    }
    @media (max-width: 720px) {
      .pills { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .pill {
      text-align: left;
      padding: 8px 10px;
      border-radius: 11px;
      border: 1px solid var(--border);
      background: var(--elevated);
      color: var(--text-2);
      cursor: pointer;
      font-size: 11.5px;
      transition: background 140ms ease, border-color 140ms ease;
    }
    .pill.active {
      background: rgba(139, 92, 246, 0.16);
      border-color: var(--accent);
      color: var(--text);
    }
    .pill strong { display: block; font-size: 12px; margin-bottom: 2px; }
    .slide {
      margin-top: 16px;
      padding: 22px;
      border-radius: 18px;
      background: var(--surface);
      border: 1px solid var(--border);
      box-shadow: var(--shadow);
    }
    .slide-kicker {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--accent);
    }
    .slide-title {
      margin: 4px 0 2px;
      font-size: 20px;
      font-weight: 700;
    }
    .slide-subtitle {
      margin: 0;
      font-size: 13px;
      color: var(--muted);
    }
    .narration {
      margin: 14px 0 18px;
      padding: 14px 16px;
      border-radius: 13px;
      background: var(--elevated);
      font-size: 14px;
      color: var(--text);
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 18px;
    }
    @media (max-width: 720px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .kpi {
      padding: 12px 14px;
      border-radius: 12px;
      background: var(--elevated);
      border: 1px solid var(--border);
    }
    .kpi-label { font-size: 11px; color: var(--muted); }
    .kpi-val {
      margin-top: 4px;
      font-size: 17px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }
    .tone-good { color: var(--good); }
    .tone-warn { color: var(--warn); }
    .tone-danger { color: var(--danger); }
    .tone-neutral { color: var(--text); }
    .highlights {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .hl-item {
      padding: 11px 14px;
      border-radius: 12px;
      background: var(--elevated);
      border: 1px solid var(--border);
    }
    .hl-top {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      align-items: center;
    }
    .hl-title { font-size: 13px; font-weight: 600; }
    .hl-detail { margin-top: 4px; font-size: 12.5px; color: var(--text-2); }
    .hl-loc {
      margin-top: 4px;
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--cyan);
    }
    .qa-card {
      margin-top: 16px;
      padding: 20px 22px;
      border-radius: 18px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .qa-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    .qa-list { display: flex; flex-direction: column; gap: 8px; }
    .qa-row {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 10px 12px;
      border-radius: 11px;
      background: var(--elevated);
      cursor: pointer;
      font-size: 13px;
    }
    .qa-row input { margin-top: 3px; accent-color: var(--accent); width: 15px; height: 15px; }
    .qa-row.checked span.qa-text { text-decoration: line-through; opacity: 0.6; }
    .footer-hint {
      margin-top: 14px;
      text-align: center;
      font-size: 11.5px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="header">
      <div>
        <h1 class="title">PrismReview 60s Walkthrough · ${safePrTitle}</h1>
        <div class="meta">
          <span>${safeRepoName}</span>
          <span>·</span>
          <span>@${safeAuthor}</span>
          <span>·</span>
          <span>${safeBranch}</span>
        </div>
        <p style="margin:8px 0 0;font-size:13px;color:var(--text-2);max-width:660px;">${safeSummary}</p>
      </div>
      <div class="badges">
        <span class="badge ${verdictClass}">${safeVerdict}</span>
        <span class="badge badge-neutral">AI Slop: ${slopRadar.overallSlopScore}/100 · ${safeSlopLabel}</span>
        <button id="themeBtn" type="button" class="btn">Chuyển giao diện Sáng/Tối</button>
        <button id="copySlackBtn" type="button" class="btn">Copy Slack Summary</button>
      </div>
    </header>

    <section class="player-bar">
      <div class="controls">
        <div class="control-group">
          <button id="playBtn" type="button" class="btn btn-primary">Phát 60s</button>
          <button id="prevBtn" type="button" class="btn">← Trước</button>
          <button id="nextBtn" type="button" class="btn">Tiếp →</button>
          <button id="resetBtn" type="button" class="btn">Phát lại</button>
        </div>
        <div id="timerLabel" class="timer">00:00 / 01:00</div>
      </div>
      <div class="progress-track">
        <div id="progressFill" class="progress-fill"></div>
      </div>
      <div id="chapterPills" class="pills"></div>
    </section>

    <main id="slideHost" class="slide">
      <div class="slide-kicker">Chương 1 / 5</div>
      <h2 class="slide-title">${initialChapterTitle}</h2>
      <div class="narration">${initialChapterNarration}</div>
    </main>

    <section class="qa-card">
      <div class="qa-header">
        <strong style="font-size:14px;">Checklist QA &amp; Tech Lead trước khi Merge</strong>
        <span id="qaCounter" class="badge badge-neutral">0 / ${bundle.qaChecklist.length} đã kiểm</span>
      </div>
      <div id="qaList" class="qa-list"></div>
    </section>

    <div class="footer-hint">Phím tắt: ← / → chuyển chương · Space phát/tạm dừng · Phím 1–5 nhảy nhanh tới chương</div>
  </div>

  <script>
    (function () {
      const DATA = ${embeddedJson};
      const chapters = DATA.chapters || [];
      const totalSec = Math.max(1, DATA.totalDurationSeconds || 60);

      let activeIdx = 0;
      let elapsedSec = 0;
      let playing = false;
      let timerId = null;
      const checkedQa = new Set();

      const chapterStarts = [];
      let acc = 0;
      for (const ch of chapters) {
        chapterStarts.push(acc);
        acc += ch.durationSeconds || 12;
      }

      const playBtn = document.getElementById('playBtn');
      const prevBtn = document.getElementById('prevBtn');
      const nextBtn = document.getElementById('nextBtn');
      const resetBtn = document.getElementById('resetBtn');
      const themeBtn = document.getElementById('themeBtn');
      const copySlackBtn = document.getElementById('copySlackBtn');
      const timerLabel = document.getElementById('timerLabel');
      const progressFill = document.getElementById('progressFill');
      const chapterPills = document.getElementById('chapterPills');
      const slideHost = document.getElementById('slideHost');
      const qaList = document.getElementById('qaList');
      const qaCounter = document.getElementById('qaCounter');

      function fmtSec(s) {
        const clamped = Math.max(0, Math.floor(s));
        const m = String(Math.floor(clamped / 60)).padStart(2, '0');
        const sec = String(clamped % 60).padStart(2, '0');
        return m + ':' + sec;
      }

      function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = String(text);
        return node;
      }

      function renderPills() {
        chapterPills.textContent = '';
        chapters.forEach((ch, idx) => {
          const btn = el('button', 'pill' + (idx === activeIdx ? ' active' : ''));
          btn.type = 'button';
          btn.appendChild(el('strong', '', 'Chương ' + ch.index + ' · ' + ch.durationSeconds + 's'));
          btn.appendChild(el('span', '', ch.title));
          btn.addEventListener('click', () => jumpToChapter(idx));
          chapterPills.appendChild(btn);
        });
      }

      function renderSlide() {
        const ch = chapters[activeIdx];
        if (!ch) return;
        slideHost.textContent = '';

        slideHost.appendChild(
          el('div', 'slide-kicker', 'Chương ' + ch.index + ' / ' + chapters.length + ' · ' + ch.durationSeconds + ' giây')
        );
        slideHost.appendChild(el('h2', 'slide-title', ch.title));
        slideHost.appendChild(el('p', 'slide-subtitle', ch.subtitle));
        slideHost.appendChild(el('div', 'narration', ch.narration));

        const kpiGrid = el('div', 'kpi-grid');
        (ch.metrics || []).forEach((m) => {
          const card = el('div', 'kpi');
          card.appendChild(el('div', 'kpi-label', m.label));
          card.appendChild(el('div', 'kpi-val tone-' + (m.tone || 'neutral'), m.value));
          kpiGrid.appendChild(card);
        });
        slideHost.appendChild(kpiGrid);

        if (ch.highlights && ch.highlights.length > 0) {
          const hlWrap = el('div', 'highlights');
          ch.highlights.forEach((h) => {
            const item = el('div', 'hl-item');
            const top = el('div', 'hl-top');
            top.appendChild(el('div', 'hl-title', h.title));
            if (h.badge) {
              top.appendChild(el('span', 'badge badge-neutral', h.badge));
            }
            item.appendChild(top);
            if (h.detail) item.appendChild(el('div', 'hl-detail', h.detail));
            if (h.filePath) {
              item.appendChild(
                el('div', 'hl-loc', h.filePath + (h.line ? ':' + h.line : ''))
              );
            }
            hlWrap.appendChild(item);
          });
          slideHost.appendChild(hlWrap);
        }
        renderPills();
      }

      function renderQa() {
        qaList.textContent = '';
        const items = DATA.qaChecklist || [];
        items.forEach((item) => {
          const isChecked = checkedQa.has(item.id);
          const row = el('label', 'qa-row' + (isChecked ? ' checked' : ''));
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = isChecked;
          cb.addEventListener('change', () => {
            if (cb.checked) checkedQa.add(item.id);
            else checkedQa.delete(item.id);
            renderQa();
          });
          row.appendChild(cb);

          const body = el('div', '');
          const badge = el(
            'span',
            'badge ' + (item.priority === 'must' ? 'badge-danger' : 'badge-warn'),
            item.priority === 'must' ? 'Bắt buộc' : 'Nên kiểm'
          );
          badge.style.marginRight = '8px';
          body.appendChild(badge);
          body.appendChild(el('span', 'qa-text', item.label));
          if (item.routePath || item.filePath) {
            body.appendChild(
              el('div', 'hl-loc', item.routePath ? 'Route: ' + item.routePath : item.filePath)
            );
          }
          row.appendChild(body);
          qaList.appendChild(row);
        });
        qaCounter.textContent = checkedQa.size + ' / ' + items.length + ' đã kiểm';
      }

      function syncTimerUi() {
        timerLabel.textContent = fmtSec(elapsedSec) + ' / ' + fmtSec(totalSec);
        progressFill.style.width = Math.min(100, (elapsedSec / totalSec) * 100).toFixed(1) + '%';
        playBtn.textContent = playing ? 'Tạm dừng' : 'Phát 60s';
      }

      function jumpToChapter(idx) {
        if (idx < 0 || idx >= chapters.length) return;
        activeIdx = idx;
        elapsedSec = chapterStarts[idx] || 0;
        renderSlide();
        syncTimerUi();
      }

      function stopPlayback() {
        playing = false;
        if (timerId) {
          clearInterval(timerId);
          timerId = null;
        }
        syncTimerUi();
      }

      function togglePlay() {
        if (playing) {
          stopPlayback();
          return;
        }
        if (elapsedSec >= totalSec) {
          elapsedSec = 0;
          activeIdx = 0;
          renderSlide();
        }
        playing = true;
        syncTimerUi();
        timerId = setInterval(() => {
          elapsedSec += 0.2;
          if (elapsedSec >= totalSec) {
            elapsedSec = totalSec;
            stopPlayback();
            return;
          }
          let nextIdx = 0;
          for (let i = 0; i < chapterStarts.length; i++) {
            if (elapsedSec >= chapterStarts[i]) nextIdx = i;
          }
          if (nextIdx !== activeIdx) {
            activeIdx = nextIdx;
            renderSlide();
          }
          syncTimerUi();
        }, 200);
      }

      playBtn.addEventListener('click', togglePlay);
      prevBtn.addEventListener('click', () => jumpToChapter(Math.max(0, activeIdx - 1)));
      nextBtn.addEventListener('click', () => jumpToChapter(Math.min(chapters.length - 1, activeIdx + 1)));
      resetBtn.addEventListener('click', () => {
        stopPlayback();
        jumpToChapter(0);
      });
      themeBtn.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme');
        document.documentElement.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
      });
      copySlackBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(DATA.slackMarkdown || '');
          copySlackBtn.textContent = 'Đã copy Slack!';
          setTimeout(() => { copySlackBtn.textContent = 'Copy Slack Summary'; }, 2000);
        } catch {
          copySlackBtn.textContent = 'Không thể copy';
        }
      });

      window.addEventListener('keydown', (e) => {
        if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          jumpToChapter(Math.min(chapters.length - 1, activeIdx + 1));
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          jumpToChapter(Math.max(0, activeIdx - 1));
        } else if (e.key === ' ') {
          e.preventDefault();
          togglePlay();
        } else if (e.key >= '1' && e.key <= '5') {
          const idx = Number(e.key) - 1;
          if (idx < chapters.length) jumpToChapter(idx);
        }
      });

      renderSlide();
      renderQa();
      syncTimerUi();
    })();
  </script>
</body>
</html>`;
}

/**
 * Synthesizes a 60-Second Interactive 5-Chapter PR Walkthrough bundle
 * complete with QA Checklist, Slack/GitHub Markdown, and XSS-safe Standalone HTML.
 */
export function buildPrWalkthrough(
  run: ReviewRun,
  options?: BuildPrWalkthroughOptions,
): PrWalkthroughBundle {
  const generatedAt = new Date().toISOString();
  const slopRadar = options?.slopRadar ?? run.slopRadar ?? analyzeAiSlopRadar(run);

  const reviewableUnits = run.units.filter(
    (u) => !(u.riskTier === 'noise' || (u.files.length > 0 && u.files.every((f) => f.isNoise))),
  );
  const activeUnits = reviewableUnits.length > 0 ? reviewableUnits : run.units;

  const totalFiles =
    run.summary.totalFiles || run.units.reduce((acc, u) => acc + u.files.length, 0);
  const logicalUnits = reviewableUnits.length || run.summary.logicalUnits || activeUnits.length;
  const noiseCollapsed = run.summary.noiseFilesCollapsed ?? 0;
  const healthScore = Math.max(0, Math.min(100, Math.round(run.summary.healthScore)));

  // Active (non-shadow, non-dismissed, non-false-positive) findings
  const activeFindings = (run.findings ?? []).filter(
    (f) => !f.shadow && f.decision !== 'dismissed' && f.decision !== 'false-positive',
  );
  const criticalFindings = activeFindings.filter((f) => f.severity === 'critical');
  const highFindings = activeFindings.filter((f) => f.severity === 'high');
  const resolvedFindingsCount = activeFindings.filter((f) => f.decision === 'accepted').length;

  // External blast radius callers (deduped by filePath:line for highlights, by unique file for counts)
  const externalCallersMap = new Map<
    string,
    { caller: BlastRadiusCaller; unitId: string; unitName: string }
  >();
  for (const unit of activeUnits) {
    for (const caller of unit.blastRadius ?? []) {
      if (caller.inPr) continue;
      const key = `${normalizePath(caller.filePath)}:${caller.line}`;
      const existing = externalCallersMap.get(key);
      if (!existing || (caller.compilerBroken && !existing.caller.compilerBroken)) {
        externalCallersMap.set(key, { caller, unitId: unit.id, unitName: unit.name });
      }
    }
  }
  const externalCallers = Array.from(externalCallersMap.values()).sort(
    (a, b) =>
      Number(Boolean(b.caller.compilerBroken)) - Number(Boolean(a.caller.compilerBroken)) ||
      a.caller.filePath.localeCompare(b.caller.filePath),
  );
  const brokenExternalCallers = externalCallers.filter((c) => c.caller.compilerBroken);
  const uniqueExternalFiles = new Set(
    externalCallers.map((c) => normalizePath(c.caller.filePath).toLowerCase()),
  );
  const uniqueBrokenExternalFiles = new Set(
    brokenExternalCallers.map((c) => normalizePath(c.caller.filePath).toLowerCase()),
  );
  const graphStats = run.architectureGraph?.stats as
    | (NonNullable<ReviewRun['architectureGraph']>['stats'] & {
        circularCycleCount?: number;
        totalExternalImpactCount?: number;
      })
    | undefined;
  const externalBlastCount = Math.max(
    uniqueExternalFiles.size,
    graphStats?.totalExternalImpactCount ?? graphStats?.externalImpactCount ?? 0,
  );
  const brokenExternalCount = Math.max(
    uniqueBrokenExternalFiles.size,
    run.compilerCheck?.brokenExternalCallers ?? 0,
  );

  // Circular dependencies & cross-feature coupling
  // Count DISTINCT circular cycles (never raw circular edges or per-file duplicate findings)
  // and exclude dismissed / false-positive findings (K5-P2-14).
  const allCircularFindings = (run.findings ?? []).filter(
    (f) => !f.shadow && f.ruleId === 'hygiene-circular-dependency',
  );
  const circularFindings = activeFindings.filter(
    (f) => f.ruleId === 'hygiene-circular-dependency',
  );
  const distinctCircularFindings = dedupeCircularFindingsByCycle(circularFindings);
  const graphCircularCycles = countDistinctCircularCyclesFromGraph(run.architectureGraph);
  const circularCount =
    allCircularFindings.length > 0
      ? distinctCircularFindings.length
      : graphCircularCycles;

  const isCrossFeatureRuleId = (ruleId: string): boolean =>
    ruleId === 'arch-cross-feature-import' || ruleId === 'struct-cross-feature-import';
  const allCrossFeatureFindings = (run.findings ?? []).filter(
    (f) => !f.shadow && isCrossFeatureRuleId(f.ruleId),
  );
  const activeCrossFeatureFindings = activeFindings.filter((f) => isCrossFeatureRuleId(f.ruleId));
  const crossFeatureCount =
    allCrossFeatureFindings.length > activeCrossFeatureFindings.length
      ? activeCrossFeatureFindings.length
      : (run.architectureGraph?.stats.crossFeatureEdgeCount ?? activeCrossFeatureFindings.length);

  // Full-Stack FE <-> BE Bridges
  const fullstack = run.fullstackReport;
  const fullstackBridgesCount = fullstack?.bridges.length ?? 0;
  const contractDriftCount = fullstack?.contractDriftCount ?? 0;
  const hasCriticalContractDrift = Boolean(
    fullstack?.bridges.some((b) => b.status !== 'matched' && b.severity === 'critical'),
  );

  // Single Source of Truth Merge Recommendation (Q-03):
  // Always derived directly from shared `evaluateMergeReadiness` so Walkthrough NEVER contradicts
  // MergeReadinessStrip or PrBriefingModal!
  const mergeGate = evaluateMergeReadiness(
    run.slopRadar === slopRadar ? run : { ...run, slopRadar },
  );
  const mergeRecommendation: PrWalkthroughBundle['mergeRecommendation'] =
    mergeGate.recommendation;

  // Top Feature Clusters — exclude `riskTier === 'noise'` units so cluster unit sum <= logicalUnits!
  const activeFindingCountByUnit = new Map<string, number>();
  for (const f of activeFindings) {
    if (f.unitId) {
      activeFindingCountByUnit.set(f.unitId, (activeFindingCountByUnit.get(f.unitId) ?? 0) + 1);
    }
  }
  const nonNoiseUnitById = new Map(
    reviewableUnits.filter((u) => u.riskTier !== 'noise').map((u) => [u.id, u]),
  );
  const topClusters =
    run.clusters.length > 0
      ? run.clusters
          .map((c) => {
            const clusterUnits = c.unitIds
              .map((id) => nonNoiseUnitById.get(id))
              .filter((u): u is AngularUnit => Boolean(u));
            if (clusterUnits.length === 0) return null;
            const sortedUnits = [...clusterUnits].sort(
              (a, b) => RISK_ORDER[a.riskTier] - RISK_ORDER[b.riskTier] || b.riskScore - a.riskScore,
            );
            const topUnit = sortedUnits[0];
            return {
              name: c.name,
              unitCount: clusterUnits.length,
              fileCount: clusterUnits.reduce((sum, u) => sum + u.files.length, 0),
              additions: clusterUnits.reduce((sum, u) => sum + u.totalAdditions, 0),
              deletions: clusterUnits.reduce((sum, u) => sum + u.totalDeletions, 0),
              maxRiskTier: topUnit.riskTier,
              findingCount: clusterUnits.reduce(
                (sum, u) => sum + (activeFindingCountByUnit.get(u.id) ?? 0),
                0,
              ),
              topUnitId: topUnit.id,
              topFilePath: topUnit.files[0]?.path,
            };
          })
          .filter((c): c is NonNullable<typeof c> => c !== null)
          .sort(
            (a, b) =>
              RISK_ORDER[a.maxRiskTier] - RISK_ORDER[b.maxRiskTier] ||
              b.findingCount - a.findingCount ||
              b.fileCount - a.fileCount,
          )
          .slice(0, 4)
      : reviewableUnits
          .filter((u) => u.riskTier !== 'noise')
          .slice()
          .sort((a, b) => RISK_ORDER[a.riskTier] - RISK_ORDER[b.riskTier] || b.riskScore - a.riskScore)
          .slice(0, 4)
          .map((u) => ({
            name: u.featureCluster || u.name,
            unitCount: 1,
            fileCount: u.files.length,
            additions: u.totalAdditions,
            deletions: u.totalDeletions,
            maxRiskTier: u.riskTier,
            findingCount: activeFindingCountByUnit.get(u.id) ?? 0,
            topUnitId: u.id,
            topFilePath: u.files[0]?.path,
          }));

  const clusterNamesText =
    topClusters.length > 0
      ? topClusters.map((c) => c.name).join(', ')
      : 'chưa phân cụm';

  // --------------------------------------------------------------------------
  // Chapter 1: Executive Impact (12s)
  // --------------------------------------------------------------------------
  const executiveSummary = `PR "${run.pr.title}" (@${run.pr.author}) gom ${totalFiles} file thành ${logicalUnits} nhóm logic (+${run.summary.totalAdditions}/-${run.summary.totalDeletions}), đạt Health Score ${healthScore}/100, AI Slop ${slopRadar.overallSlopScore}/100 — khuyến nghị: ${verdictLabelVi(mergeRecommendation)}.`;

  const chapter1: PrWalkthroughChapter = {
    id: 'ch-1-executive-impact',
    index: 1,
    durationSeconds: 12,
    kind: 'executive-impact',
    title: 'Tổng quan tác động PR',
    subtitle: 'Quy mô thu gọn, Điểm sức khỏe, AI Slop & Cụm tính năng trọng tâm',
    narration: `PR ${run.pr.number ? `#${run.pr.number} ` : ''}"${run.pr.title}" thu gọn từ ${totalFiles} file xuống ${logicalUnits} nhóm logic${noiseCollapsed > 0 ? ` (đã gộp ${noiseCollapsed} file nhiễu)` : ''}, thay đổi +${run.summary.totalAdditions}/-${run.summary.totalDeletions} dòng. Health Score đạt ${healthScore}/100, AI Slop Radar ở mức ${slopRadar.overallSlopScore}/100 (${slopVerdictLabelVi(slopRadar.verdict)}). Cụm chính: ${clusterNamesText}.`,
    metrics: [
      {
        label: 'Thu gọn quy mô',
        value: `${totalFiles} → ${logicalUnits} nhóm`,
        tone: 'neutral',
      },
      {
        label: 'Health Score',
        value: `${healthScore}/100`,
        tone: healthScore >= 80 ? 'good' : healthScore >= 55 ? 'warn' : 'danger',
      },
      {
        label: 'Khuyến nghị Merge',
        value: verdictLabelVi(mergeRecommendation),
        tone:
          mergeRecommendation === 'ready'
            ? 'good'
            : mergeRecommendation === 'review-carefully'
              ? 'warn'
              : 'danger',
      },
      {
        label: 'AI Slop Score',
        value: `${slopRadar.overallSlopScore}/100`,
        tone:
          slopRadar.overallSlopScore < 25
            ? 'good'
            : slopRadar.overallSlopScore < 55
              ? 'warn'
              : 'danger',
      },
    ],
    highlights: topClusters.map((c) => ({
      title: `Cụm ${c.name}`,
      detail: `${c.unitCount} nhóm · ${c.fileCount} file (+${c.additions}/-${c.deletions}) · ${c.findingCount} phát hiện`,
      unitId: c.topUnitId,
      filePath: c.topFilePath,
      badge: c.maxRiskTier.toUpperCase(),
    })),
  };

  // --------------------------------------------------------------------------
  // Chapter 2: Architecture Flow & Blast Radius (12s)
  // --------------------------------------------------------------------------
  const archHighlights: PrWalkthroughChapter['highlights'] = [];
  for (const item of externalCallers.slice(0, 3)) {
    archHighlights.push({
      title: item.caller.compilerBroken
        ? `Caller ngoài PR gãy tsc: ${item.caller.symbol}`
        : `Caller ngoài PR phụ thuộc: ${item.caller.symbol}`,
      detail:
        item.caller.compilerMessage ||
        `File ngoài PR tham chiếu tới nhóm ${item.unitName}: ${item.caller.snippet.trim().slice(0, 110)}`,
      filePath: item.caller.filePath,
      line: item.caller.line,
      unitId: item.unitId,
      badge: item.caller.compilerBroken
        ? item.caller.compilerCode || 'TSC ERROR'
        : 'BLAST RADIUS',
    });
  }
  for (const cf of distinctCircularFindings.slice(0, 2)) {
    archHighlights.push({
      title: cf.title || 'Phát hiện vòng lặp phụ thuộc (Circular Dependency)',
      detail: cf.message,
      filePath: cf.filePath,
      line: cf.line,
      unitId: cf.unitId,
      badge: 'CIRCULAR',
    });
  }
  if (fullstack) {
    for (const bridge of fullstack.bridges.filter((b) => b.status !== 'matched').slice(0, 2)) {
      archHighlights.push({
        title: `Lệch hợp đồng FE ↔ BE: ${bridge.method} ${bridge.path}`,
        detail: bridge.driftDetails.join('; ') || `Trạng thái: ${bridge.status}`,
        filePath: bridge.frontendCall.filePath,
        line: bridge.frontendCall.line,
        badge: bridge.status.toUpperCase(),
      });
    }
  }
  if (archHighlights.length === 0) {
    archHighlights.push({
      title: 'Biên kiến trúc ổn định, không có tác động lan truyền ngoài PR',
      detail: 'Không ghi nhận caller ngoài PR bị ảnh hưởng hay vòng lặp phụ thuộc mới.',
      badge: 'CLEAN',
    });
  }

  const focusNodeIds = run.architectureGraph
    ? run.architectureGraph.nodes
        .filter(
          (n) =>
            n.hasBlastRadius ||
            (circularCount > 0 && n.hasCircular) ||
            (crossFeatureCount > 0 && n.hasCrossFeature) ||
            n.compilerErrorCount > 0,
        )
        .slice(0, 8)
        .map((n) => n.id)
    : undefined;

  const fullstackText = fullstack
    ? ` Phân tích Full-Stack phát hiện ${fullstackBridgesCount} cầu nối FE↔BE (${contractDriftCount} lệch hợp đồng).`
    : '';

  const chapter2: PrWalkthroughChapter = {
    id: 'ch-2-architecture-flow',
    index: 2,
    durationSeconds: 12,
    kind: 'architecture-flow',
    title: 'Luồng kiến trúc & Blast Radius',
    subtitle: 'Tác động ra ngoài PR, Circular Dependency & Liên kết Cross-Feature',
    narration: `PR ảnh hưởng tới ${externalBlastCount} vị trí ngoài phạm vi PR${brokenExternalCount > 0 ? ` (trong đó ${brokenExternalCount} caller bị trình biên dịch tsc báo lỗi)` : ''}, ghi nhận ${circularCount} vòng lặp phụ thuộc và ${crossFeatureCount} liên kết chéo giữa các feature.${fullstackText}`,
    metrics: [
      {
        label: 'Blast Radius ngoài PR',
        value: `${externalBlastCount}`,
        tone: brokenExternalCount > 0 ? 'danger' : externalBlastCount > 0 ? 'warn' : 'good',
      },
      {
        label: 'Circular Cycles',
        value: `${circularCount}`,
        tone: circularCount > 0 ? 'danger' : 'good',
      },
      {
        label: 'Cross-Feature',
        value: `${crossFeatureCount}`,
        tone: crossFeatureCount > 0 ? 'warn' : 'neutral',
      },
      fullstack
        ? {
            label: 'Cầu nối FE ↔ BE',
            value: `${fullstackBridgesCount} (${contractDriftCount} lệch)`,
            tone: contractDriftCount > 0 ? 'danger' : 'good',
          }
        : {
            label: 'Nhóm rủi ro cao',
            value: `${run.summary.highRiskUnits}`,
            tone: run.summary.highRiskUnits > 0 ? 'warn' : 'good',
          },
    ],
    highlights: archHighlights,
    focusNodeIds,
  };

  // --------------------------------------------------------------------------
  // Chapter 3: Critical Risks & Merge Blockers (14s)
  // --------------------------------------------------------------------------
  const riskHighlights: PrWalkthroughChapter['highlights'] = [];

  for (const broken of brokenExternalCallers.slice(0, 2)) {
    riskHighlights.push({
      title: `Gãy biên dịch ngoài PR: ${broken.caller.symbol}`,
      detail:
        broken.caller.compilerMessage ||
        `External caller tại ${broken.caller.filePath}:${broken.caller.line} gãy sau thay đổi chữ ký.`,
      filePath: broken.caller.filePath,
      line: broken.caller.line,
      unitId: broken.unitId,
      badge: broken.caller.compilerCode || 'BROKEN TSC',
    });
  }

  const prioritizedFindings = [...criticalFindings, ...highFindings]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.line - b.line)
    .slice(0, 4);

  for (const f of prioritizedFindings) {
    riskHighlights.push({
      title: f.title,
      detail: f.message,
      filePath: f.filePath,
      line: f.line,
      unitId: f.unitId,
      badge: f.severity.toUpperCase(),
    });
  }

  for (const sig of slopRadar.signals.filter((s) => s.severity === 'high').slice(0, 2)) {
    riskHighlights.push({
      title: `[AI Slop] ${sig.title}`,
      detail: sig.detail,
      filePath: sig.filePath,
      line: sig.line,
      unitId: sig.unitId,
      badge: 'AI SLOP',
    });
  }

  if (riskHighlights.length === 0) {
    riskHighlights.push({
      title: 'Không có rủi ro chặn Merge mức Critical hoặc High',
      detail: 'Tất cả quy tắc AST, kiểm tra trình biên dịch và AI Slop Radar mức cao đều sạch.',
      badge: 'SAFE',
    });
  }

  const chapter3: PrWalkthroughChapter = {
    id: 'ch-3-critical-risks',
    index: 3,
    durationSeconds: 14,
    kind: 'critical-risks',
    title: 'Top rủi ro chặn Merge',
    subtitle: 'Lỗi Critical/High, External Caller gãy tsc & Cảnh báo AI Slop',
    narration:
      criticalFindings.length + highFindings.length + brokenExternalCount + slopRadar.signals.length === 0
        ? 'Không phát hiện lỗi Critical/High, không có caller gãy build và không có tín hiệu AI Slop nghiêm trọng nào chặn Merge.'
        : `Cần ưu tiên xử lý ${criticalFindings.length} lỗi Critical, ${highFindings.length} lỗi High${brokenExternalCount > 0 ? `, ${brokenExternalCount} external caller gãy tsc` : ''} và ${slopRadar.signals.length} tín hiệu từ AI Slop Radar (${slopRadar.stats.silentCatches} catch nuốt lỗi, ${slopRadar.stats.deletedTests} test bị xóa/skip).`,
    metrics: [
      {
        label: 'Lỗi Critical',
        value: `${criticalFindings.length}`,
        tone: criticalFindings.length > 0 ? 'danger' : 'good',
      },
      {
        label: 'Lỗi High',
        value: `${highFindings.length}`,
        tone: highFindings.length > 0 ? 'warn' : 'good',
      },
      {
        label: 'Caller gãy tsc',
        value: `${brokenExternalCount}`,
        tone: brokenExternalCount > 0 ? 'danger' : 'good',
      },
      {
        label: 'Tín hiệu AI Slop',
        value: `${slopRadar.signals.length}`,
        tone:
          slopRadar.verdict === 'high-ai-slop'
            ? 'danger'
            : slopRadar.signals.length > 0
              ? 'warn'
              : 'good',
      },
    ],
    highlights: riskHighlights.slice(0, 6),
  };

  // --------------------------------------------------------------------------
  // Chapter 4: Visual / E2E & Self-Healing Scope (10s)
  // --------------------------------------------------------------------------
  const affectedRoutes = extractAffectedRoutes(run, activeUnits);
  const uiComponentUnits = activeUnits.filter(
    (u) =>
      u.kind === 'component-triplet' ||
      u.files.some((f) => f.role === 'component-html' || f.role === 'component-scss' || f.role === 'component-ts'),
  );
  const templateChangedFiles = activeUnits.flatMap((u) =>
    u.files
      .filter((f) => !f.isNoise && (f.role === 'component-html' || f.role === 'component-scss'))
      .map((f) => ({ file: f, unitId: u.id })),
  );
  const selectorRiskFindings = activeFindings.filter((f) =>
    /selector|testid|locator|template|innerhtml|aria|e2e/i.test(`${f.ruleId} ${f.title} ${f.message}`),
  );

  const e2eHighlights: PrWalkthroughChapter['highlights'] = [];
  for (const r of affectedRoutes.slice(0, 3)) {
    e2eHighlights.push({
      title: `Route ảnh hưởng: ${r.routePath}`,
      detail: `Phát hiện từ ${fileBasename(r.filePath)} — cần smoke-test giao diện & luồng tương tác chính.`,
      filePath: r.filePath,
      unitId: r.unitId,
      badge: 'ROUTE',
    });
  }
  for (const sig of slopRadar.signals.filter((s) => s.kind === 'deleted-test-assertion').slice(0, 2)) {
    e2eHighlights.push({
      title: sig.title,
      detail: sig.detail,
      filePath: sig.filePath,
      line: sig.line,
      unitId: sig.unitId,
      badge: 'TEST RISK',
    });
  }
  if (e2eHighlights.length === 0 && uiComponentUnits.length > 0) {
    for (const u of uiComponentUnits.slice(0, 3)) {
      e2eHighlights.push({
        title: `UI Component: ${u.name}`,
        detail: `${u.files.length} file (+${u.totalAdditions}/-${u.totalDeletions}) trong cụm ${u.featureCluster}.`,
        filePath: u.files[0]?.path,
        unitId: u.id,
        badge: 'UI',
      });
    }
  }
  if (e2eHighlights.length === 0) {
    e2eHighlights.push({
      title: 'PR chủ yếu thay đổi tầng logic / service / cấu hình',
      detail: 'Không có file template HTML/SCSS hoặc route giao diện nào bị sửa trực tiếp.',
      badge: 'NON-UI',
    });
  }

  const chapter4: PrWalkthroughChapter = {
    id: 'ch-4-visual-e2e',
    index: 4,
    durationSeconds: 10,
    kind: 'visual-e2e',
    title: 'Phạm vi kiểm thử E2E & Giao diện',
    subtitle: 'Route ảnh hưởng, Component UI, Template Selector & Độ phủ Test',
    narration: `Ghi nhận ${affectedRoutes.length} route và ${uiComponentUnits.length} UI component nằm trong phạm vi PR (${templateChangedFiles.length} file template/style đổi).${slopRadar.stats.deletedTests > 0 ? ` Cảnh báo: phát hiện ${slopRadar.stats.deletedTests} dấu hiệu xóa assertion hoặc .skip() trong test.` : ' Không phát hiện hành vi xóa/skip test bất thường.'}`,
    metrics: [
      {
        label: 'Route ảnh hưởng',
        value: `${affectedRoutes.length}`,
        tone: affectedRoutes.length > 3 ? 'warn' : 'neutral',
      },
      {
        label: 'UI Components',
        value: `${uiComponentUnits.length}`,
        tone: 'neutral',
      },
      {
        label: 'Xóa / Skip Test',
        value: `${slopRadar.stats.deletedTests}`,
        tone: slopRadar.stats.deletedTests > 0 ? 'danger' : 'good',
      },
      {
        label: 'Rủi ro Selector/UI',
        value: `${selectorRiskFindings.length}`,
        tone: selectorRiskFindings.length > 0 ? 'warn' : 'good',
      },
    ],
    highlights: e2eHighlights,
  };

  // --------------------------------------------------------------------------
  // QA Checklist & Chapter 5: QA & Tech Lead Checklist (12s)
  // --------------------------------------------------------------------------
  const qaChecklist: PrWalkthroughBundle['qaChecklist'] = [];
  let qaSeq = 1;
  const addQa = (
    label: string,
    priority: 'must' | 'should',
    extra?: { routePath?: string; filePath?: string },
  ): void => {
    qaChecklist.push({
      id: `qa-${qaSeq++}`,
      label,
      priority,
      ...extra,
    });
  };

  if (brokenExternalCount > 0) {
    const firstBroken = brokenExternalCallers[0];
    addQa(
      `Sửa ${brokenExternalCount} external caller bị gãy biên dịch tsc (bắt đầu từ ${firstBroken ? fileBasename(firstBroken.caller.filePath) : 'báo cáo compiler'})`,
      'must',
      firstBroken ? { filePath: firstBroken.caller.filePath } : undefined,
    );
  }

  for (const cf of criticalFindings.slice(0, 2)) {
    addQa(
      `Xử lý lỗi Critical: ${cf.title} (${fileBasename(cf.filePath)}:${cf.line})`,
      'must',
      { filePath: cf.filePath },
    );
  }

  if (slopRadar.stats.deletedTests > 0) {
    const firstDel = slopRadar.signals.find((s) => s.kind === 'deleted-test-assertion');
    addQa(
      `Xác minh lý do xóa assertion hoặc thêm .skip() trong ${slopRadar.stats.deletedTests} vị trí test`,
      mergeRecommendation === 'ready' ? 'should' : 'must',
      firstDel ? { filePath: firstDel.filePath } : undefined,
    );
  }

  if (slopRadar.stats.silentCatches > 0) {
    const firstCatch = slopRadar.signals.find((s) => s.kind === 'silent-catch-swallow');
    addQa(
      `Bổ sung xử lý lỗi / logging cho ${slopRadar.stats.silentCatches} khối catch{} đang nuốt lỗi âm thầm`,
      mergeRecommendation === 'ready' ? 'should' : 'must',
      firstCatch ? { filePath: firstCatch.filePath } : undefined,
    );
  }

  if (contractDriftCount > 0 && fullstack) {
    const firstDrift = fullstack.bridges.find((b) => b.status !== 'matched');
    addQa(
      `Đồng bộ lại ${contractDriftCount} hợp đồng API FE ↔ BE đang lệch DTO hoặc HTTP method`,
      hasCriticalContractDrift ? 'must' : 'should',
      firstDrift ? { filePath: firstDrift.frontendCall.filePath } : undefined,
    );
  }

  if (highFindings.length > 0) {
    addQa(
      `Rà soát ${highFindings.length} cảnh báo mức High và quyết định Accept/Dismiss trước khi duyệt`,
      'should',
      { filePath: highFindings[0].filePath },
    );
  }

  for (const r of affectedRoutes.slice(0, 2)) {
    addQa(`Smoke test giao diện và luồng chính trên route ${r.routePath}`, 'should', {
      routePath: r.routePath,
      filePath: r.filePath,
    });
  }

  const dismissedDupKeys = new Set<string>();
  const activeDupKeys = new Set<string>();
  for (const f of run.findings ?? []) {
    if (!f.duplicateMatch) continue;
    const key = `${normalizePath(f.duplicateMatch.newFilePath)}::${f.duplicateMatch.newSymbol}`;
    if (f.shadow || f.decision === 'dismissed' || f.decision === 'false-positive') {
      dismissedDupKeys.add(key);
    } else {
      activeDupKeys.add(key);
    }
  }
  const activeDuplicates = (run.duplicates ?? []).filter((d) => {
    const key = `${normalizePath(d.newFilePath)}::${d.newSymbol}`;
    return !(dismissedDupKeys.has(key) && !activeDupKeys.has(key));
  });

  if (activeDuplicates.length > 0) {
    addQa(
      `Kiểm tra ${activeDuplicates.length} đoạn code trùng với Repo DNA để tái sử dụng thay vì tạo mới`,
      'should',
      { filePath: activeDuplicates[0].newFilePath },
    );
  }

  if (qaChecklist.length === 0) {
    addQa('Xác nhận CI build + unit tests xanh hoàn toàn trước khi bấm Merge', 'should');
    addQa('Kiểm tra nhanh luồng nghiệp vụ chính bị ảnh hưởng bởi PR trên môi trường local/staging', 'should');
  } else if (qaChecklist.length === 1) {
    addQa('Xác nhận CI build + unit tests xanh hoàn toàn trước khi bấm Merge', 'should');
  }

  const mustCount = qaChecklist.filter((q) => q.priority === 'must').length;
  const shouldCount = qaChecklist.filter((q) => q.priority === 'should').length;

  const chapter5: PrWalkthroughChapter = {
    id: 'ch-5-qa-checklist',
    index: 5,
    durationSeconds: 12,
    kind: 'qa-checklist',
    title: 'Checklist QA & Tech Lead trước khi Merge',
    subtitle: 'Danh sách kiểm tay bắt buộc & khuyến nghị trước khi duyệt PR',
    narration:
      mustCount > 0
        ? `Có ${mustCount} hạng mục BẮT BUỘC và ${shouldCount} hạng mục khuyến nghị cần xác nhận tay trước khi bấm Merge. Có thể tích trực tiếp từng mục hoặc xuất Slack/HTML gửi cho đội ngũ.`
        : `Không có hạng mục chặn cứng — chỉ cần hoàn tất ${shouldCount} bước kiểm tra khuyến nghị bên dưới trước khi bấm Merge.`,
    metrics: [
      {
        label: 'Bắt buộc (Must)',
        value: `${mustCount}`,
        tone: mustCount > 0 ? 'danger' : 'good',
      },
      {
        label: 'Khuyến nghị (Should)',
        value: `${shouldCount}`,
        tone: shouldCount > 0 ? 'warn' : 'neutral',
      },
      {
        label: 'Phát hiện đã duyệt',
        value: `${resolvedFindingsCount}/${activeFindings.length}`,
        tone:
          activeFindings.length === 0 || resolvedFindingsCount === activeFindings.length
            ? 'good'
            : 'warn',
      },
      {
        label: 'Tổng thời lượng',
        value: '60 giây',
        tone: 'neutral',
      },
    ],
    highlights: qaChecklist.slice(0, 5).map((item) => ({
      title: item.label,
      detail: item.routePath
        ? `Route kiểm thử: ${item.routePath}`
        : item.filePath
          ? `File liên quan: ${item.filePath}`
          : 'Hạng mục xác minh trước khi merge',
      filePath: item.filePath,
      badge: item.priority === 'must' ? 'BẮT BUỘC' : 'NÊN KIỂM',
    })),
  };

  const chapters: PrWalkthroughChapter[] = [chapter1, chapter2, chapter3, chapter4, chapter5];
  const totalDurationSeconds = chapters.reduce((sum, c) => sum + c.durationSeconds, 0);

  const partialBundle: Omit<PrWalkthroughBundle, 'slackMarkdown' | 'standaloneHtml'> = {
    id: `walkthrough-${run.id}`,
    runId: run.id,
    generatedAt,
    prTitle: run.pr.title,
    repoName: run.repoName,
    totalDurationSeconds,
    mergeRecommendation,
    executiveSummary,
    chapters,
    qaChecklist,
  };

  const slackMarkdown = buildSlackMarkdown(run, partialBundle, slopRadar, {
    totalFiles,
    logicalUnits,
    noiseCollapsed,
    healthScore,
    criticalCount: criticalFindings.length,
    highCount: highFindings.length,
    externalBlastCount,
    brokenExternalCount,
  });

  const standaloneHtml = buildStandaloneHtml(
    run,
    { ...partialBundle, slackMarkdown },
    slopRadar,
  );

  return {
    ...partialBundle,
    slackMarkdown,
    standaloneHtml,
  };
}
