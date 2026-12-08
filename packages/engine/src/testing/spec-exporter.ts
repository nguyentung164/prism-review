import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BackendApiTestCaseResult,
  BackendApiVerificationReport,
  ExportPlaywrightSpecRequest,
  ExportPlaywrightSpecResponse,
  PrRuntimeVerificationRun,
  PrTestCase,
  PrTestCaseResult,
  PrTestPlan,
  ReviewRun,
} from '@prism/shared';

// ============================================================================
// Standalone Vendor-Free Playwright Spec Exporter
// ============================================================================

export type ExportPlaywrightSpecOptions = ExportPlaywrightSpecRequest & {
  baseUrl?: string;
  verification?: PrRuntimeVerificationRun | null;
  apiReport?: BackendApiVerificationReport | null;
};

const ALLOWED_EXPORT_SPEC_EXT_RE = /\.(?:spec|test|e2e)\.(?:ts|js)$/i;

function resolveExportableBaseUrl(candidates: Array<string | undefined | null>): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (/sandbox:\/\//i.test(trimmed)) continue;
    if (!/^https?:\/\//i.test(trimmed)) continue;
    // Reject corrupted double-scheme URLs such as "http://sandbox://prism-preview"
    if (trimmed.indexOf('://', 8) !== -1) continue;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        continue;
      }
      if (parsed.hostname.toLowerCase() === 'sandbox') continue;
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      continue;
    }
  }
  return 'http://localhost:4200';
}

function repoRealPrefix(repoReal: string): string {
  return repoReal.endsWith(path.sep) ? repoReal : `${repoReal}${path.sep}`;
}

function isContainedInDir(candidatePath: string, rootReal: string): boolean {
  if (candidatePath === rootReal) return false;
  return candidatePath.startsWith(repoRealPrefix(rootReal));
}

function hasForbiddenGitSegment(relPosixPath: string): boolean {
  return relPosixPath
    .split('/')
    .some((seg) => seg.toLowerCase() === '.git');
}

function escapeSingleQuoted(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/\r?\n/g, ' ');
}

function escapeDoubleQuoted(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/\r?\n/g, ' ');
}

function quoteSingleJs(value: string): string {
  return `'${escapeSingleQuoted(value)}'`;
}

function escapeTemplateLiteral(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r?\n/g, ' ');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeComment(value: string): string {
  return value.replace(/\*\//g, '* /').replace(/\r?\n/g, ' ').trim();
}

function createBadRequestError(message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 400;
  return err;
}

async function resolveSafeExportPath(
  repoPath: string,
  rawOutputPath: string,
  allowOverwrite: boolean,
): Promise<{
  repoReal: string;
  absolutePath: string;
  relativePath: string;
}> {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0 || repoPath.includes('\0')) {
    throw createBadRequestError('Invalid repoPath: repository path must be a non-empty string.');
  }

  let repoReal: string;
  try {
    repoReal = await fs.realpath(repoPath);
  } catch (err) {
    throw createBadRequestError(
      `Invalid repoPath "${repoPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const repoStat = await fs.stat(repoReal);
  if (!repoStat.isDirectory()) {
    throw createBadRequestError(`Invalid repoPath "${repoPath}": path is not a directory.`);
  }

  if (
    typeof rawOutputPath !== 'string' ||
    rawOutputPath.trim().length === 0 ||
    rawOutputPath.includes('\0')
  ) {
    throw createBadRequestError('Invalid outputPath: must be a non-empty relative file path.');
  }

  const trimmed = rawOutputPath.trim();
  // Reject absolute paths outright (POSIX root or Windows drive paths) so callers always pass repo-relative paths
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": path must stay inside repository root.`,
    );
  }

  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.length === 0 || hasForbiddenGitSegment(normalized)) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": writing inside ".git/" or empty path is forbidden.`,
    );
  }

  const candidate = path.resolve(repoReal, normalized);
  if (!isContainedInDir(candidate, repoReal)) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": path traversal outside repository root is forbidden.`,
    );
  }

  if (!ALLOWED_EXPORT_SPEC_EXT_RE.test(normalized)) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": output file must end with .spec.ts, .test.ts, .e2e.ts, .spec.js, .test.js, or .e2e.js.`,
    );
  }

  // Check if target already exists (including broken symlinks via lstat)
  let existingLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    existingLstat = await fs.lstat(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  if (existingLstat) {
    if (existingLstat.isDirectory()) {
      throw createBadRequestError(
        `Invalid outputPath "${rawOutputPath}": target path is a directory.`,
      );
    }

    let realTarget: string;
    try {
      realTarget = await fs.realpath(candidate);
    } catch {
      throw createBadRequestError(
        `Invalid outputPath "${rawOutputPath}": target symlink cannot be resolved safely inside repository.`,
      );
    }

    if (!isContainedInDir(realTarget, repoReal)) {
      throw createBadRequestError(
        `Invalid outputPath "${rawOutputPath}": target symlink escapes repository root.`,
      );
    }

    const relFromReal = path.relative(repoReal, realTarget).split(path.sep).join('/');
    if (hasForbiddenGitSegment(relFromReal)) {
      throw createBadRequestError(
        `Invalid outputPath "${rawOutputPath}": writing inside ".git/" is forbidden.`,
      );
    }

    if (!ALLOWED_EXPORT_SPEC_EXT_RE.test(relFromReal)) {
      throw createBadRequestError(
        `Invalid outputPath "${rawOutputPath}": resolved file "${relFromReal}" must end with .spec.ts, .test.ts, .e2e.ts, .spec.js, .test.js, or .e2e.js.`,
      );
    }

    if (!allowOverwrite) {
      throw createBadRequestError(
        `File "${relFromReal}" already exists and overwrite is disabled.`,
      );
    }

    return {
      repoReal,
      absolutePath: realTarget,
      relativePath: relFromReal,
    };
  }

  // Target does not exist yet: walk upward to nearest existing ancestor and verify realpath containment
  // AND check hasForbiddenGitSegment on the RESOLVED path (ancestorReal + remainingSegments) so
  // in-repo directory symlinks pointing to `.git` or `.git/hooks` can never escape the `.git` guard.
  let cursor = path.dirname(candidate);
  let ancestorReal: string | null = null;
  let remainingTail = '';
  while (cursor !== path.dirname(cursor)) {
    try {
      ancestorReal = await fs.realpath(cursor);
      remainingTail = path.relative(cursor, candidate);
      break;
    } catch (innerErr) {
      const innerCode = (innerErr as NodeJS.ErrnoException | undefined)?.code;
      if (innerCode === 'ENOENT') {
        cursor = path.dirname(cursor);
        continue;
      }
      throw innerErr;
    }
  }

  if (!ancestorReal) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": unable to resolve parent directory inside repository root.`,
    );
  }

  if (ancestorReal !== repoReal && !isContainedInDir(ancestorReal, repoReal)) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": parent directory resolves outside repository root.`,
    );
  }

  const resolvedTarget = path.resolve(ancestorReal, remainingTail);
  if (!isContainedInDir(resolvedTarget, repoReal)) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": resolved path escapes repository root.`,
    );
  }

  const resolvedRelativePath = path.relative(repoReal, resolvedTarget).split(path.sep).join('/');
  if (hasForbiddenGitSegment(resolvedRelativePath)) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": writing inside ".git/" is forbidden.`,
    );
  }

  if (!ALLOWED_EXPORT_SPEC_EXT_RE.test(resolvedRelativePath)) {
    throw createBadRequestError(
      `Invalid outputPath "${rawOutputPath}": resolved file "${resolvedRelativePath}" must end with .spec.ts, .test.ts, .e2e.ts, .spec.js, .test.js, or .e2e.js.`,
    );
  }

  return {
    repoReal,
    absolutePath: resolvedTarget,
    relativePath: resolvedRelativePath,
  };
}

async function writeFileAtomically(filePath: string, content: string): Promise<number> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const buffer = Buffer.from(content, 'utf8');
  const tmpPath = path.join(
    dir,
    `.prism-spec-export-${process.pid}-${crypto.randomUUID().slice(0, 12)}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, buffer, { mode: 0o644 });
    await fs.rename(tmpPath, filePath);
    return buffer.byteLength;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// ============================================================================
// Selector Healing Substitution
// ============================================================================

interface SelectorReplacement {
  originalSelector: string;
  healedSelector: string;
  strategy?: string;
  confidence?: number;
}

function extractTestIdValue(selector: string): string | null {
  const trimmed = selector.trim();
  const attrMatch = trimmed.match(/^\[\s*data-testid\s*=\s*["']([^"']+)["']\s*\]$/);
  if (attrMatch?.[1]) return attrMatch[1];

  const locatorMatch = trimmed.match(/^page\.getByTestId\(\s*["']([^"']+)["']\s*\)$/);
  if (locatorMatch?.[1]) return locatorMatch[1];

  return null;
}

function extractAttrValue(selector: string, attrName: string): string | null {
  const re = new RegExp(`\\[\\s*${escapeRegExp(attrName)}\\s*=\\s*["']([^"']+)["']\\s*\\]`);
  const m = selector.match(re);
  return m?.[1] ?? null;
}

function collectSelectorReplacements(
  tc: PrTestCase,
  result?: PrTestCaseResult,
): SelectorReplacement[] {
  if (!result) return [];

  const replacements: SelectorReplacement[] = [];
  const seen = new Set<string>();

  const pushReplacement = (item: SelectorReplacement): void => {
    const orig = item.originalSelector.trim();
    const healed = item.healedSelector.trim();
    if (!orig || !healed || orig === healed) return;
    const key = `${orig}=>${healed}`;
    if (seen.has(key)) return;
    seen.add(key);
    replacements.push({
      ...item,
      originalSelector: orig,
      healedSelector: healed,
    });
  };

  for (const proposal of result.healedSelectors ?? []) {
    pushReplacement({
      originalSelector: proposal.originalSelector,
      healedSelector: proposal.healedSelector,
      strategy: proposal.strategy,
      confidence: proposal.confidence,
    });
  }

  for (const stepTrace of result.steps ?? []) {
    if (stepTrace.status !== 'healed' || !stepTrace.healedSelector) continue;
    const planStep = tc.steps[stepTrace.stepIndex];
    if (planStep?.selector) {
      pushReplacement({
        originalSelector: planStep.selector,
        healedSelector: stepTrace.healedSelector,
      });
    }
  }

  return replacements;
}

function replaceSelectorInsideStringLiterals(
  code: string,
  originalSelector: string,
  healedSelector: string,
): string {
  const escapedOrigSingle = escapeSingleQuoted(originalSelector);
  const escapedOrigDouble = escapeDoubleQuoted(originalSelector);
  const escapedHealedSingle = escapeSingleQuoted(healedSelector);
  const escapedHealedDouble = escapeDoubleQuoted(healedSelector);
  const escapedHealedTemplate = escapeTemplateLiteral(healedSelector);

  const replaceInChunk = (chunk: string, quote: "'" | '"' | '`'): string => {
    const replacement =
      quote === "'"
        ? escapedHealedSingle
        : quote === '"'
          ? escapedHealedDouble
          : escapedHealedTemplate;
    const needles =
      quote === "'"
        ? [originalSelector, escapedOrigSingle]
        : quote === '"'
          ? [originalSelector, escapedOrigDouble]
          : [originalSelector, escapeTemplateLiteral(originalSelector)];

    let out = chunk;
    for (const needle of new Set(needles)) {
      if (needle && out.includes(needle)) {
        out = out.split(needle).join(replacement);
      }
    }
    return out;
  };

  let out = '';
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];

    // Preserve line comments verbatim
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i);
      if (nl === -1) {
        out += code.slice(i);
        break;
      }
      out += code.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    // Preserve block comments verbatim
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end === -1) {
        out += code.slice(i);
        break;
      }
      out += code.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Quote-aware single/double string literals
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let escaped = false;
      while (j < len) {
        const c = code[j];
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === quote) {
          break;
        }
        j += 1;
      }
      if (j < len && code[j] === quote) {
        const inner = code.slice(i + 1, j);
        out += `${quote}${replaceInChunk(inner, quote)}${quote}`;
        i = j + 1;
        continue;
      }
    }

    // Template literals (preserving ${...} interpolations)
    if (ch === '`') {
      out += '`';
      i += 1;
      let segStart = i;
      let escaped = false;
      let exprDepth = 0;
      while (i < len) {
        const c = code[i];
        if (exprDepth > 0) {
          if (c === '{') exprDepth += 1;
          else if (c === '}') {
            exprDepth -= 1;
            if (exprDepth === 0) {
              out += '}';
              i += 1;
              segStart = i;
              continue;
            }
          }
          out += c;
          i += 1;
          continue;
        }
        if (escaped) {
          escaped = false;
          i += 1;
          continue;
        }
        if (c === '\\') {
          escaped = true;
          i += 1;
          continue;
        }
        if (c === '$' && code[i + 1] === '{') {
          out += replaceInChunk(code.slice(segStart, i), '`');
          out += '${';
          exprDepth = 1;
          i += 2;
          continue;
        }
        if (c === '`') {
          out += replaceInChunk(code.slice(segStart, i), '`');
          out += '`';
          i += 1;
          segStart = i;
          break;
        }
        i += 1;
      }
      if (i >= len && segStart < len && exprDepth === 0) {
        out += code.slice(segStart);
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function applySingleSelectorReplacement(code: string, pair: SelectorReplacement): string {
  let updated = code;
  const { originalSelector, healedSelector } = pair;
  const jsonHealed = JSON.stringify(healedSelector);

  const singleHealed = quoteSingleJs(healedSelector);

  // 1. Quoted literal substitution first so quotes (e.g. `Don't click`) are always safely escaped
  const origVariants = new Set<string>([
    originalSelector,
    escapeSingleQuoted(originalSelector),
    JSON.stringify(originalSelector).slice(1, -1),
  ]);
  for (const variant of origVariants) {
    if (!variant) continue;
    const singleQuoted = `'${variant}'`;
    if (updated.includes(singleQuoted)) {
      updated = updated.split(singleQuoted).join(singleHealed);
    }
    const doubleQuoted = `"${variant}"`;
    if (updated.includes(doubleQuoted)) {
      updated = updated.split(doubleQuoted).join(jsonHealed);
    }
    const backtickQuoted = `\`${variant}\``;
    if (updated.includes(backtickQuoted)) {
      updated = updated.split(backtickQuoted).join(singleHealed);
    }
  }

  // Fallback for partial occurrences inside string literals: quote-context-aware escaping
  // so replacing inside `"..."`, `'...'`, or `` `...` `` NEVER breaks TypeScript syntax.
  if (
    updated.includes(originalSelector) ||
    updated.includes(escapeSingleQuoted(originalSelector)) ||
    updated.includes(escapeDoubleQuoted(originalSelector))
  ) {
    updated = replaceSelectorInsideStringLiterals(updated, originalSelector, healedSelector);
  }

  // 2. Smart getByTestId('old') substitution when originalSelector is [data-testid="old"]
  const origTestId = extractTestIdValue(originalSelector);
  if (origTestId) {
    const healedTestId = extractTestIdValue(healedSelector);
    const getByTestIdRe = new RegExp(
      `page\\.getByTestId\\(\\s*(['"])${escapeRegExp(origTestId)}\\1\\s*\\)`,
      'g',
    );
    if (healedTestId) {
      updated = updated.replace(
        getByTestIdRe,
        `page.getByTestId(${quoteSingleJs(healedTestId)})`,
      );
    } else {
      updated = updated.replace(
        getByTestIdRe,
        `page.locator(${singleHealed})`,
      );
    }
  }

  // 3. Smart getByPlaceholder / getByLabel / getByRole substitutions when attribute selectors were healed
  const origPlaceholder = extractAttrValue(originalSelector, 'placeholder');
  if (origPlaceholder) {
    const re = new RegExp(
      `page\\.getByPlaceholder\\(\\s*(['"])${escapeRegExp(origPlaceholder)}\\1\\s*\\)`,
      'g',
    );
    const healedPlaceholder = extractAttrValue(healedSelector, 'placeholder');
    updated = updated.replace(
      re,
      healedPlaceholder
        ? `page.getByPlaceholder(${quoteSingleJs(healedPlaceholder)})`
        : `page.locator(${singleHealed})`,
    );
  }

  const origAriaLabel = extractAttrValue(originalSelector, 'aria-label');
  if (origAriaLabel) {
    const labelRe = new RegExp(
      `page\\.getByLabel\\(\\s*(['"])${escapeRegExp(origAriaLabel)}\\1\\s*\\)`,
      'g',
    );
    const roleRe = new RegExp(
      `page\\.getByRole\\(\\s*['"]button['"]\\s*,\\s*\\{\\s*name:\\s*(['"])${escapeRegExp(origAriaLabel)}\\1\\s*\\}\\s*\\)`,
      'g',
    );
    const healedAria = extractAttrValue(healedSelector, 'aria-label');
    updated = updated.replace(
      labelRe,
      healedAria
        ? `page.getByLabel(${quoteSingleJs(healedAria)})`
        : `page.locator(${singleHealed})`,
    );
    updated = updated.replace(
      roleRe,
      healedAria
        ? `page.getByRole('button', { name: ${quoteSingleJs(healedAria)} })`
        : `page.locator(${singleHealed})`,
    );
  }

  return updated;
}

function buildFallbackPlaywrightTestCode(tc: PrTestCase, baseUrl: string): string {
  const lines: string[] = [];
  lines.push(`test(${JSON.stringify(tc.title)}, async ({ page }) => {`);
  lines.push(
    `  const baseUrl = process.env.PLAYWRIGHT_BASE_URL ?? process.env.BASE_URL ?? '${escapeSingleQuoted(baseUrl)}';`,
  );
  lines.push(`  const consoleErrors: string[] = [];`);
  lines.push(`  const pageErrors: string[] = [];`);
  lines.push(`  page.on('console', (msg) => {`);
  lines.push(`    if (msg.type() === 'error') consoleErrors.push(msg.text());`);
  lines.push(`  });`);
  lines.push(`  page.on('pageerror', (err) => pageErrors.push(err.message));`);
  lines.push('');

  let hasNavigated = false;
  for (const step of tc.steps) {
    if (step.action === 'goto') {
      const target = step.value || tc.routePath || '/';
      const normalized = target.startsWith('/') ? target : `/${target}`;
      lines.push(
        `  await page.goto(\`\${baseUrl}${escapeTemplateLiteral(normalized)}\`, { waitUntil: 'domcontentloaded' });`,
      );
      hasNavigated = true;
    } else if (step.action === 'wait') {
      if (step.selector) {
        lines.push(
          `  await expect(page.locator(${JSON.stringify(step.selector)}).first()).toBeVisible();`,
        );
      } else {
        lines.push(`  await page.waitForLoadState('networkidle').catch(() => {});`);
      }
    } else if (step.action === 'click' && step.selector) {
      lines.push(
        `  await page.locator(${JSON.stringify(step.selector)}).first().click();`,
      );
    } else if (step.action === 'fill' && step.selector) {
      lines.push(
        `  await page.locator(${JSON.stringify(step.selector)}).first().fill(${JSON.stringify(step.value ?? 'test')});`,
      );
    } else if (step.action === 'assert' && step.selector) {
      lines.push(
        `  await expect(page.locator(${JSON.stringify(step.selector)}).first()).toBeVisible();`,
      );
    }
  }

  if (!hasNavigated) {
    const route = tc.routePath?.startsWith('/') ? tc.routePath : `/${tc.routePath || ''}`;
    lines.push(
      `  await page.goto(\`\${baseUrl}${escapeTemplateLiteral(route)}\`, { waitUntil: 'domcontentloaded' });`,
    );
  }

  lines.push('');
  lines.push(`  expect(consoleErrors).toEqual([]);`);
  lines.push(`  expect(pageErrors).toEqual([]);`);
  lines.push(`});`);
  return lines.join('\n');
}

function normalizeStandaloneTestCode(rawCode: string, baseUrl: string): string {
  // Replace PrismReview-specific env var references and strip any synthetic/corrupted sandbox:// URLs
  return rawCode
    .replace(/https?:\/\/sandbox:\/\/prism-preview/gi, baseUrl)
    .replace(/sandbox:\/\/prism-preview/gi, baseUrl)
    .replace(
      /const\s+baseUrl\s*=\s*process\.env\.(?:PRISM_BASE_URL|PLAYWRIGHT_BASE_URL|BASE_URL)(?:\s*(?:\?\?|\|\|)\s*process\.env\.(?:PRISM_BASE_URL|PLAYWRIGHT_BASE_URL|BASE_URL))*\s*(?:\?\?|\|\|)\s*['"][^'"]*['"];/g,
      `const baseUrl = process.env.PLAYWRIGHT_BASE_URL ?? process.env.BASE_URL ?? '${escapeSingleQuoted(baseUrl)}';`,
    )
    .replace(
      /process\.env\.PRISM_BASE_URL\s*(?:\?\?|\|\|)/g,
      'process.env.PLAYWRIGHT_BASE_URL ?? process.env.BASE_URL ??',
    );
}

// ============================================================================
// Backend API Contract & Security Playwright Block
// ============================================================================

function formatExpectedStatusCheck(expectedStatus: number[]): string {
  const valid = expectedStatus.filter((code) => Number.isInteger(code) && code >= 100 && code < 600);
  if (valid.length === 1) {
    return `expect(response.status()).toBe(${valid[0]});`;
  }
  if (valid.length > 1) {
    return `expect([${valid.join(', ')}]).toContain(response.status());`;
  }
  return `expect(response.status()).toBeLessThan(500);`;
}

const SAFE_DTO_FIELD_RE = /^[a-zA-Z_$][a-zA-Z0-9_$-]{0,63}$/;
const API_ERROR_ONLY_FIELDS = new Set([
  'error',
  'errors',
  'message',
  'statusCode',
  'status',
  'code',
  'stack',
  'detail',
  'details',
]);

function extractExpectedApiFields(item: BackendApiTestCaseResult): string[] {
  const fields: string[] = [];
  const seen = new Set<string>();
  const addField = (raw: string): void => {
    const cleaned = raw.trim();
    if (!cleaned || !SAFE_DTO_FIELD_RE.test(cleaned) || seen.has(cleaned)) return;
    seen.add(cleaned);
    fields.push(cleaned);
  };

  // 1. Extract explicit DTO fields from schema-contract titles: e.g. `Schema contract: GET /api/orders (id, total)`
  if (item.kind === 'schema-contract') {
    const parenMatch = /\(([^()]+)\)\s*$/.exec(item.title.trim());
    if (parenMatch?.[1]) {
      for (const token of parenMatch[1].split(',')) {
        addField(token);
      }
    }
  }

  // 2. Fallback: extract top-level JSON keys from non-truncated responsePreview for happy-path / schema-contract
  if (
    fields.length === 0 &&
    (item.kind === 'happy-path' || item.kind === 'schema-contract') &&
    typeof item.responsePreview === 'string' &&
    item.responsePreview.trim().length > 0 &&
    !item.responsePreview.trim().endsWith('…')
  ) {
    try {
      const parsed: unknown = JSON.parse(item.responsePreview.trim());
      let sampleObj: Record<string, unknown> | null = null;
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0])) {
        sampleObj = parsed[0] as Record<string, unknown>;
      } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const dataVal = obj.data;
        if (Array.isArray(dataVal) && dataVal.length > 0 && dataVal[0] && typeof dataVal[0] === 'object' && !Array.isArray(dataVal[0])) {
          sampleObj = dataVal[0] as Record<string, unknown>;
        } else if (dataVal && typeof dataVal === 'object' && !Array.isArray(dataVal)) {
          sampleObj = dataVal as Record<string, unknown>;
        } else {
          sampleObj = obj;
        }
      }
      if (sampleObj) {
        const keys = Object.keys(sampleObj);
        const nonErrorKeys = keys.filter((k) => !API_ERROR_ONLY_FIELDS.has(k));
        if (nonErrorKeys.length > 0) {
          for (const key of keys.slice(0, 6)) {
            addField(key);
          }
        }
      }
    } catch {
      // Truncated or non-JSON preview — omit field list and keep generic JSON shape check
    }
  }

  return fields.slice(0, 8);
}

function buildApiTestBlock(
  apiReport: BackendApiVerificationReport,
  selectedResults: BackendApiTestCaseResult[],
): string {
  const apiBaseDefault = resolveExportableBaseUrl([apiReport.apiBaseUrl]);
  const testBlocks = selectedResults.map((item) => {
    const normalizedEndpoint = item.endpoint.startsWith('/') ? item.endpoint : `/${item.endpoint}`;
    const testTitle = `[${item.kind}] ${item.method} ${normalizedEndpoint} — ${item.title}`;
    const isWriteMethod =
      item.method === 'POST' || item.method === 'PUT' || item.method === 'PATCH';
    const expectedFields = extractExpectedApiFields(item);
    const expectsJsonShape =
      (item.kind === 'happy-path' || item.kind === 'schema-contract') && item.actualStatus !== 204;

    const lines: string[] = [];
    if (item.probableFilePath) {
      lines.push(`  // Source: ${sanitizeComment(item.probableFilePath)}`);
    }
    lines.push(`  test('${escapeSingleQuoted(testTitle)}', async ({ request }) => {`);
    lines.push(
      `    const apiBaseUrl = (process.env.API_BASE_URL ?? process.env.BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL ?? '${escapeSingleQuoted(apiBaseDefault)}').replace(/\\/+$/, '');`,
    );
    lines.push(`    const headers: Record<string, string> = { Accept: 'application/json' };`);

    if (item.kind === 'invalid-role') {
      lines.push(
        `    headers['Authorization'] = \`Bearer \${process.env.TEST_INVALID_ROLE_TOKEN ?? 'invalid-role-token'}\`;`,
      );
    } else if (item.kind !== 'missing-auth') {
      lines.push(`    if (process.env.API_BEARER_TOKEN) {`);
      lines.push(`      headers['Authorization'] = \`Bearer \${process.env.API_BEARER_TOKEN}\`;`);
      lines.push(`    }`);
      lines.push(`    if (process.env.API_COOKIE_HEADER) {`);
      lines.push(`      headers['Cookie'] = process.env.API_COOKIE_HEADER;`);
      lines.push(`    }`);
    }

    if (item.kind === 'bad-payload' && isWriteMethod) {
      lines.push(`    headers['Content-Type'] = 'application/json';`);
      lines.push(
        `    const response = await request.fetch(\`\${apiBaseUrl}${escapeTemplateLiteral(normalizedEndpoint)}\`, {`,
      );
      lines.push(`      method: '${item.method}',`);
      lines.push(`      headers,`);
      lines.push(`      data: {},`);
      lines.push(`    });`);
    } else {
      lines.push(
        `    const response = await request.fetch(\`\${apiBaseUrl}${escapeTemplateLiteral(normalizedEndpoint)}\`, {`,
      );
      lines.push(`      method: '${item.method}',`);
      lines.push(`      headers,`);
      lines.push(`    });`);
    }

    lines.push(`    ${formatExpectedStatusCheck(item.expectedStatus)}`);

    if (expectsJsonShape) {
      lines.push(`    if (response.status() >= 200 && response.status() < 300 && response.status() !== 204) {`);
      lines.push(`      const contentType = (response.headers()['content-type'] ?? '').toLowerCase();`);
      lines.push(`      expect(contentType).toContain('json');`);
      lines.push(`      const body: unknown = await response.json();`);
      lines.push(`      expect(body).toBeDefined();`);
      lines.push(`      expect(body !== null && typeof body === 'object').toBe(true);`);
      if (expectedFields.length > 0) {
        const serializedFields = expectedFields.map((f) => quoteSingleJs(f)).join(', ');
        lines.push(`      const expectedFields = [${serializedFields}] as const;`);
        lines.push(`      const rawItem = Array.isArray(body) ? body[0] : body;`);
        lines.push(`      if (rawItem && typeof rawItem === 'object') {`);
        lines.push(`        const record = rawItem as Record<string, unknown>;`);
        if (expectedFields.includes('data')) {
          lines.push(`        const target: Record<string, unknown> = record;`);
        } else {
          lines.push(
            `        const unwrapped = 'data' in record && record.data && typeof record.data === 'object' ? (Array.isArray(record.data) ? record.data[0] : record.data) : record;`,
          );
          lines.push(
            `        const target = unwrapped && typeof unwrapped === 'object' ? (unwrapped as Record<string, unknown>) : record;`,
          );
        }
        lines.push(`        for (const field of expectedFields) {`);
        lines.push(`          expect(target).toHaveProperty(field);`);
        lines.push(`        }`);
        lines.push(`      }`);
      }
      lines.push(`    }`);
    }

    lines.push(`  });`);
    return lines.join('\n');
  });

  return [
    `test.describe('Backend API Contract & Security', () => {`,
    testBlocks.join('\n\n'),
    `});`,
  ].join('\n');
}

// ============================================================================
// Public Export API
// ============================================================================

export async function exportPlaywrightSpecToRepo(
  run: ReviewRun,
  plan: PrTestPlan,
  opts?: ExportPlaywrightSpecOptions,
): Promise<ExportPlaywrightSpecResponse> {
  const defaultRelPath = `tests/prism-review/pr-${run.pr?.number || 'working-tree'}.spec.ts`;
  const requestedPath = opts?.outputPath ?? defaultRelPath;
  const allowOverwrite = opts?.overwrite !== false;

  const { absolutePath, relativePath } = await resolveSafeExportPath(
    run.repoPath,
    requestedPath,
    allowOverwrite,
  );

  const verification = opts?.verification ?? null;
  const apiReport = opts?.apiReport ?? verification?.apiReport ?? null;
  const onlyPassedOrHealed = opts?.onlyPassedOrHealed === true;
  const includeApiTests = opts?.includeApiTests !== false;

  const resultByTestId = new Map<string, PrTestCaseResult>();
  for (const res of verification?.results ?? []) {
    resultByTestId.set(res.testCaseId, res);
  }

  const effectiveBaseUrl = resolveExportableBaseUrl([
    opts?.baseUrl,
    verification?.baseUrl,
    plan.baseUrl,
  ]);
  const allPlanCases = Array.isArray(plan.testCases) ? plan.testCases : [];

  const selectedUiCases =
    onlyPassedOrHealed && verification
      ? allPlanCases.filter((tc) => {
          const res = resultByTestId.get(tc.id);
          return res?.status === 'passed' || res?.status === 'healed';
        })
      : allPlanCases;

  const selectedApiResults: BackendApiTestCaseResult[] =
    includeApiTests && apiReport && Array.isArray(apiReport.results) && apiReport.results.length > 0
      ? onlyPassedOrHealed
        ? apiReport.results.filter((r) => r.status === 'passed')
        : apiReport.results.filter((r) => r.status !== 'skipped')
      : [];

  let totalHealedSelectorsApplied = 0;

  const uiTestBlocks = selectedUiCases.map((tc) => {
    const res = resultByTestId.get(tc.id);
    const replacements = collectSelectorReplacements(tc, res);

    let testCode =
      typeof tc.playwrightCode === 'string' && tc.playwrightCode.trim().length > 0
        ? normalizeStandaloneTestCode(tc.playwrightCode.trim(), effectiveBaseUrl)
        : buildFallbackPlaywrightTestCode(tc, effectiveBaseUrl);

    const appliedComments: string[] = [];
    for (const pair of replacements) {
      const nextCode = applySingleSelectorReplacement(testCode, pair);
      if (nextCode !== testCode) {
        testCode = nextCode;
        totalHealedSelectorsApplied += 1;
        appliedComments.push(
          `  // Auto-healed locator: ${sanitizeComment(pair.healedSelector)}`,
        );
      }
    }

    const metaComment = `  // [${tc.category.toUpperCase()} | ${tc.priority}] Source: ${sanitizeComment(tc.sourceFilePath)}`;
    const indentedBody = testCode
      .split('\n')
      .map((line) => (line.length > 0 ? `  ${line}` : ''))
      .join('\n');

    return [metaComment, ...appliedComments, indentedBody].join('\n');
  });

  const prLabel = run.pr?.number ? `PR #${run.pr.number}` : 'Working Tree';
  const prTitle = run.pr?.title || run.repoName || 'PR Verification';
  const describeName = `${prLabel} — ${prTitle}`;
  const testCount = selectedUiCases.length + selectedApiResults.length;

  const sections: string[] = [
    [
      `/**`,
      ` * Standalone Playwright E2E Spec (${sanitizeComment(prLabel)}: ${sanitizeComment(prTitle)})`,
      ` * Framework: ${sanitizeComment(plan.detectedFramework || 'generic')} | Default Base URL: ${sanitizeComment(effectiveBaseUrl)}`,
      ` * Exported Tests: ${testCount} (${selectedUiCases.length} UI, ${selectedApiResults.length} API)${totalHealedSelectorsApplied > 0 ? ` | Auto-healed selectors applied: ${totalHealedSelectorsApplied}` : ''}`,
      ` * Zero external runtime dependencies — runs directly with @playwright/test.`,
      ` *`,
      ` * Run locally:`,
      ` *   PLAYWRIGHT_BASE_URL=${sanitizeComment(effectiveBaseUrl)} npx playwright test ${sanitizeComment(relativePath)}`,
      ` *   (BASE_URL=${sanitizeComment(effectiveBaseUrl)} is also supported for both UI and API tests)`,
      ` */`,
      `import { test, expect } from '@playwright/test';`,
    ].join('\n'),
  ];

  if (uiTestBlocks.length > 0) {
    sections.push(
      [
        `test.describe('${escapeSingleQuoted(describeName)}', () => {`,
        uiTestBlocks.join('\n\n'),
        `});`,
      ].join('\n'),
    );
  } else if (selectedApiResults.length === 0) {
    sections.push(
      `// No test cases matched the export filter${onlyPassedOrHealed ? ' (onlyPassedOrHealed: true)' : ''}.`,
    );
  }

  if (apiReport && selectedApiResults.length > 0) {
    sections.push(buildApiTestBlock(apiReport, selectedApiResults));
  }

  const finalSpecContent = `${sections.join('\n\n')}\n`;
  const bytesWritten = await writeFileAtomically(absolutePath, finalSpecContent);

  return {
    ok: true,
    relativePath,
    absolutePath,
    testCount,
    bytesWritten,
  };
}
