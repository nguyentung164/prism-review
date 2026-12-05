import crypto from 'node:crypto';
import {
  COMPILE_RULE_SCHEMA,
  type CompileRuleRequest,
  type CompileRuleResponse,
  type FindingCategory,
  type FindingSeverity,
  type ReviewRule,
  type RuleEngineKind
} from '@prism/shared';
import { checkRegexSafety } from '../rules/dry-run.js';
import { runClaudeStructured } from './claude-cli.js';
import { runCodexStructured } from './codex-cli.js';

interface CompiledRulePayload {
  explanation: string;
  rule: {
    id: string;
    name: string;
    description: string;
    engine: 'ast-regex' | 'structure' | 'ai-scoped';
    category: FindingCategory;
    severity: 'critical' | 'high' | 'medium' | 'low';
    globs: string[];
    excludeGlobs?: string[];
    pattern?: string;
    allowedPaths?: string[];
    disallowedPaths?: string[];
    triggers?: string[];
    promptInstruction?: string;
    goodExample?: string;
    badExample?: string;
  };
}

const TRIGGER_STOP_WORDS = new Set([
  // Vietnamese (with and without diacritics)
  'khong', 'không', 'duoc', 'được', 'phai', 'phải', 'trong', 'dung', 'dùng',
  'cho', 'cua', 'của', 'cac', 'các', 'truc', 'trực', 'tiep', 'tiếp',
  'dat', 'đặt', 'chi', 'chỉ', 'nen', 'nên', 'cam', 'cấm', 'tranh', 'tránh',
  'thay', 'bang', 'bằng', 'hoac', 'hoặc', 'nhung', 'những', 'nguoi', 'người',
  'viec', 'việc', 'tao', 'tạo', 'moi', 'mới', 'tren', 'trên', 'duoi', 'dưới',
  'ngoai', 'ngoài', 'nhieu', 'nhiều', 'khac', 'khác', 'thuoc', 'thuộc',
  'khi', 'neu', 'nếu', 'vao', 'vào', 'voi', 'với', 'qua', 'gom', 've', 'về',
  'dua', 'đưa', 'chuyen', 'chuyển', 'tat', 'tất', 'nhu', 'như', 'het', 'hết',
  'muc', 'mục', 'thu', 'thư', 'nay', 'này', 'kia', 'day', 'đây', 'tai', 'tại',
  // English
  'should', 'never', 'must', 'avoid', 'from', 'with', 'this', 'that',
  'have', 'been', 'will', 'when', 'into', 'only', 'also', 'more', 'than',
  'then', 'them', 'they', 'their', 'your', 'every', 'each', 'file', 'files',
  'code', 'rule', 'using', 'used', 'make', 'sure', 'always', 'dont', 'cannot',
  'cant', 'instead', 'direct', 'directly', 'forbid', 'forbidden', 'prohibit',
  'prohibited', 'place', 'placed', 'folder', 'directory', 'inside', 'outside',
  'allow', 'allowed', 'disallow', 'disallowed', 'project', 'team', 'standard'
]);

function stripVietnameseDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd');
}

function normalizeFolderGlob(rawPath: string): string {
  const cleaned = rawPath
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (!cleaned) return '';
  if (cleaned.includes('*')) return cleaned;
  if (/^src\//i.test(cleaned)) return `${cleaned}/**`;
  return `**/${cleaned}/**`;
}

function extractStructurePaths(text: string): {
  allowedPaths: string[];
  disallowedPaths: string[];
  globsHint?: string[];
  patternHint?: string;
  goodExample?: string;
  badExample?: string;
} {
  const allowedPaths: string[] = [];
  const disallowedPaths: string[] = [];
  const lower = text.toLowerCase();

  // Match folder/path mentions like `shared/constants/`, `features/`, `src/app/shared/models`
  const pathRe = /`?((?:src\/)?(?:[a-zA-Z0-9_-]+\/)+[a-zA-Z0-9_-]*\/?)`?/g;
  const disallowCueRe =
    /(không được|không nên|không đặt|không để|cấm|tránh|never|forbid|not in|outside|disallowed|ban|avoid|no\s+\S+\s+in)\s*[^,.;]*$/i;
  const allowCueRe =
    /(phải|gom về|đưa vào|đặt trong|đặt ở|chuyển về|chỉ được|chỉ nằm|must|only in|allowed|should be in|place in|move to|live in|belong in)\s*[^,.;]*$/i;

  for (const m of text.matchAll(pathRe)) {
    const raw = m[1];
    if (!raw || raw.length < 3) continue;
    // Skip URLs or regex-like fragments
    if (/^https?:\/\//i.test(raw) || raw.includes('..')) continue;
    const glob = normalizeFolderGlob(raw);
    if (!glob) continue;

    const idx = m.index ?? 0;
    const prefix = text.slice(Math.max(0, idx - 60), idx);
    const clause = prefix.split(/[,.;!?]/).pop() ?? prefix;

    if (disallowCueRe.test(clause)) {
      if (!disallowedPaths.includes(glob)) disallowedPaths.push(glob);
    } else if (allowCueRe.test(clause)) {
      if (!allowedPaths.includes(glob)) allowedPaths.push(glob);
    } else if (/(features|components|pages)\/?$/i.test(raw.replace(/\/+$/, ''))) {
      if (!disallowedPaths.includes(glob)) disallowedPaths.push(glob);
    } else {
      if (!allowedPaths.includes(glob)) allowedPaths.push(glob);
    }
  }

  let globsHint: string[] | undefined;
  let patternHint: string | undefined;

  // Detect optional backticked code construct e.g. "cấm định nghĩa `export const` trong `features/`"
  const codeConstructMatch = text.match(/`(export\s+(?:const|enum|interface|type|function|class)|const\s+|enum\s+)`/i);
  if (codeConstructMatch?.[1]) {
    const tokens = codeConstructMatch[1].trim().split(/\s+/);
    patternHint = `\\b${tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')}\\b`;
  }

  if (/\b(const|constant|constants)\b/i.test(lower)) {
    globsHint = patternHint
      ? ['**/*.ts', '!**/*.spec.ts']
      : ['**/*.const.ts', '**/*.constants.ts', '**/constants.ts', '**/const.ts'];
    if (allowedPaths.length === 0 && disallowedPaths.length === 0) {
      allowedPaths.push('**/shared/constants/**', '**/core/constants/**', '**/constants/**');
      disallowedPaths.push('**/features/**/components/**');
    }
  } else if (/\b(model|models|interface|dto)\b/i.test(lower)) {
    globsHint = ['**/*.model.ts', '**/*.interface.ts', '**/*.dto.ts'];
    if (allowedPaths.length === 0 && disallowedPaths.length === 0) {
      allowedPaths.push('**/models/**', '**/shared/models/**', '**/types/**');
      disallowedPaths.push('**/components/**');
    }
  } else if (/\b(pipe|pipes)\b/i.test(lower)) {
    globsHint = ['**/*.pipe.ts'];
    if (allowedPaths.length === 0 && disallowedPaths.length === 0) {
      allowedPaths.push('**/shared/pipes/**', '**/pipes/**');
    }
  } else if (/\b(util|utils|helper|helpers)\b/i.test(lower)) {
    globsHint = ['**/*.util.ts', '**/*.helper.ts', '**/utils/**/*.ts'];
    if (allowedPaths.length === 0 && disallowedPaths.length === 0) {
      allowedPaths.push('**/shared/utils/**', '**/core/utils/**');
      disallowedPaths.push('**/features/**/components/**');
    }
  }

  const sampleFile =
    globsHint?.[0]?.includes('const')
      ? 'order.const.ts'
      : globsHint?.[0]?.includes('model')
        ? 'order.model.ts'
        : globsHint?.[0]?.includes('pipe')
          ? 'currency.pipe.ts'
          : 'example.ts';

  const firstAllowedDir = allowedPaths[0]?.replace(/^\*\*\//, '').replace(/\/\*\*$/, '');
  const firstDisallowedDir = disallowedPaths[0]?.replace(/^\*\*\//, '').replace(/\/\*\*$/, '');

  const goodExample = firstAllowedDir
    ? patternHint
      ? `// src/app/${firstAllowedDir}/${sampleFile}\nexport const EXAMPLE = {};`
      : `src/app/${firstAllowedDir}/${sampleFile}`
    : undefined;
  const badExample = firstDisallowedDir
    ? patternHint
      ? `// src/app/${firstDisallowedDir}/${sampleFile}\nexport const EXAMPLE = {};`
      : `src/app/${firstDisallowedDir}/${sampleFile}`
    : undefined;

  return { allowedPaths, disallowedPaths, globsHint, patternHint, goodExample, badExample };
}

function extractCleanTriggers(text: string): string[] {
  // Split on whitespace and punctuation while keeping Unicode words intact so Vietnamese words are properly filtered
  const rawTokens = text
    .split(/[\s,.;:!?()[\]{}"'`/\\<>|+=-]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const triggers: string[] = [];
  const seen = new Set<string>();

  for (const token of rawTokens) {
    const lower = token.toLowerCase();
    const asciiLower = stripVietnameseDiacritics(lower);
    if (TRIGGER_STOP_WORDS.has(lower) || TRIGGER_STOP_WORDS.has(asciiLower)) continue;
    // Only keep technical ASCII identifiers / API names (e.g. localStorage, HttpClient, OnPush, takeUntilDestroyed)
    if (!/^[a-zA-Z_$][a-zA-Z0-9_$.]{2,}$/.test(token)) continue;
    if (token.length < 3 || token.length > 48) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    triggers.push(token);
    if (triggers.length >= 8) break;
  }

  return triggers;
}

function slugifyRuleId(text: string): string {
  const ascii = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const suffix = crypto.randomBytes(2).toString('hex');
  return `custom-${ascii || 'rule'}-${suffix}`;
}

function isValidRegex(pattern: string): boolean {
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

export function compileRuleHeuristically(req: CompileRuleRequest): CompileRuleResponse {
  const text = req.naturalLanguage.trim();
  const lower = text.toLowerCase();

  // Detect file globs from phrasing
  const globs: string[] = [];
  if (/\b(html|template|@if|@for|ngif|ngfor|innerhtml)\b/i.test(lower)) {
    globs.push('**/*.component.html');
  }
  if (/\b(scss|css|style|hex|color|màu)\b/i.test(lower)) {
    globs.push('**/*.scss');
  }
  if (/\b(service|api|http|endpoint)\b/i.test(lower)) {
    globs.push('**/*.service.ts');
  }
  if (/\b(component|onpush|lifecycle)\b/i.test(lower) && globs.length === 0) {
    globs.push('**/*.component.ts');
  }
  if (/\b(route|guard|interceptor|auth)\b/i.test(lower)) {
    globs.push('**/*route*.ts', '**/*guard*.ts', '**/*interceptor*.ts');
  }
  if (globs.length === 0) {
    globs.push('**/*.ts', '!**/*.spec.ts');
  }

  // Detect severity
  let severity: FindingSeverity = 'medium';
  if (/(critical|bắt buộc cấm|nghiêm trọng|bảo mật|security|xss|token|password|leak)/i.test(lower)) {
    severity = 'high';
    if (/(xss|password|secret|auth bypass|critical|sql|injection)/i.test(lower)) {
      severity = 'critical';
    }
  } else if (/(cấm|không được|forbid|never|must not|prohibit|ban)/i.test(lower)) {
    severity = 'high';
  } else if (/(nên|recommend|prefer|warning|cảnh báo)/i.test(lower)) {
    severity = 'medium';
  }

  // Detect category
  let category: FindingCategory = 'ai-logic';
  if (/(trùng|duplicate|tái sử dụng|reuse|đã có sẵn)/i.test(lower)) {
    category = 'duplicate';
  } else if (/(thư mục|folder|directory|đặt ở|placement|layer|import chéo|shared\/)/i.test(lower)) {
    category = 'structure';
  } else if (/(đồng nhất|consistent|chuẩn|inject\(\)|signals|convention)/i.test(lower)) {
    category = 'consistency';
  } else if (/(bảo mật|security|xss|auth|guard|token|localstorage|sanitize|pii)/i.test(lower)) {
    category = 'security';
  }

  // Check if rule maps cleanly to a deterministic regex pattern
  const knownTokenMatchers: Array<{ test: RegExp; regex: string; label: string; bad: string; good: string }> = [
    {
      test: /\blocalstorage\b/i,
      regex: '\\blocalStorage\\.(setItem|getItem|removeItem)\\b',
      label: 'localStorage direct access',
      bad: `localStorage.setItem('access_token', token);`,
      good: `this.authStorageService.setSession(session);`
    },
    {
      test: /\bsessionstorage\b/i,
      regex: '\\bsessionStorage\\.(setItem|getItem|removeItem)\\b',
      label: 'sessionStorage direct access',
      bad: `sessionStorage.setItem('key', value);`,
      good: `this.storageService.set('key', value);`
    },
    {
      test: /\bconsole\.(log|warn|error|debug)\b|console\.log/i,
      regex: '\\bconsole\\.(log|debug|info)\\s*\\(',
      label: 'console.log usage',
      bad: `console.log('debug', payload);`,
      good: `this.logger.debug('payload', payload);`
    },
    {
      test: /\bsettimeout\b/i,
      regex: '\\bsetTimeout\\s*\\(',
      label: 'raw setTimeout usage',
      bad: `setTimeout(() => this.refresh(), 300);`,
      good: `timer(300).pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.refresh());`
    },
    {
      test: /\bmoment\b/i,
      regex: `from\\s+['"]moment['"]`,
      label: 'moment.js import',
      bad: `import moment from 'moment';`,
      good: `import { formatDate } from '@shared/utils/date.util';`
    },
    {
      test: /\bwindow\.(location|alert|confirm|prompt)\b|\balert\(/i,
      regex: '\\b(window\\.)?(alert|confirm|prompt)\\s*\\(',
      label: 'browser alert/confirm/prompt',
      bad: `window.confirm('Are you sure?');`,
      good: `this.dialogService.confirm({ title: 'Confirm' });`
    },
    {
      test: /\bhttpclient\b/i,
      regex: '\\bHttpClient\\b',
      label: 'direct HttpClient usage',
      bad: `private readonly http = inject(HttpClient);`,
      good: `private readonly api = inject(BaseApiService);`
    }
  ];

  // Also check explicit backticked identifier e.g. "Cấm dùng `fooBar`"
  const backtickMatch = text.match(/`([a-zA-Z0-9_$.-]+)`/);

  let engine: RuleEngineKind = 'ai-scoped';
  let pattern: string | undefined;
  let allowedPaths: string[] | undefined;
  let disallowedPaths: string[] | undefined;
  let goodExample: string | undefined;
  let badExample: string | undefined;
  let explanation: string;

  const knownHit = knownTokenMatchers.find((m) => m.test.test(text));
  if (knownHit && category !== 'structure') {
    engine = 'ast-regex';
    category = category === 'security' ? 'security' : 'ast';
    pattern = knownHit.regex;
    badExample = knownHit.bad;
    goodExample = knownHit.good;
    explanation = `Compiled into a 100% deterministic ast-regex rule targeting ${knownHit.label} (zero AI tokens needed).`;
  } else if (category === 'structure') {
    const structInfo = extractStructurePaths(text);
    if (structInfo.allowedPaths.length > 0 || structInfo.disallowedPaths.length > 0) {
      engine = 'structure';
      if (structInfo.globsHint && structInfo.globsHint.length > 0) {
        globs.splice(0, globs.length, ...structInfo.globsHint);
      }
      if (structInfo.allowedPaths.length > 0) allowedPaths = structInfo.allowedPaths;
      if (structInfo.disallowedPaths.length > 0) disallowedPaths = structInfo.disallowedPaths;
      if (structInfo.patternHint) pattern = structInfo.patternHint;
      goodExample = structInfo.goodExample;
      badExample = structInfo.badExample;
      explanation =
        'Compiled into a 100% deterministic structure rule enforcing folder placement via allowedPaths/disallowedPaths.';
    } else {
      engine = 'ai-scoped';
      explanation =
        'No explicit folder paths were detected for deterministic structure matching, so this rule was compiled into a scoped AI architecture rule.';
    }
  } else if (backtickMatch && /(cấm|không dùng|forbid|ban|avoid|never use|prohibit)/i.test(lower)) {
    const escaped = backtickMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    engine = 'ast-regex';
    category = category === 'ai-logic' ? 'ast' : category;
    pattern = `\\b${escaped}\\b`;
    badExample = `// Violates rule\n${backtickMatch[1]}(...)`;
    explanation = `Compiled into a deterministic ast-regex rule matching \`${backtickMatch[1]}\`.`;
  } else {
    engine = 'ai-scoped';
    explanation =
      'This rule involves semantic judgment, so it was compiled into a scoped AI auditor rule (runs only on matching files/triggers).';
  }

  // Validate compiled regex via ReDoS & breadth safety gate
  if (pattern) {
    const safety = checkRegexSafety(pattern);
    if (!safety.safe) {
      pattern = undefined;
      if (engine === 'ast-regex') {
        engine = 'ai-scoped';
        explanation = `Downgraded to ai-scoped because compiled regex failed safety gate: ${safety.warning}`;
      }
    }
  }

  const triggers = extractCleanTriggers(text);

  const effectiveBad = badExample ?? (req.sampleCode?.trim() || undefined);
  const effectiveGood = goodExample;

  const name = text.length > 72 ? `${text.slice(0, 69).trim()}...` : text;
  const rule: ReviewRule = {
    id: slugifyRuleId(text),
    name,
    description: text,
    enabled: true,
    engine,
    category,
    severity,
    globs,
    ...(pattern ? { pattern } : {}),
    ...(allowedPaths && allowedPaths.length > 0 ? { allowedPaths } : {}),
    ...(disallowedPaths && disallowedPaths.length > 0 ? { disallowedPaths } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(engine === 'ai-scoped'
      ? {
          promptInstruction: `Enforce this team standard strictly: ${text}. Only flag clear violations with exact line numbers and a concrete fix.`
        }
      : {}),
    ...(effectiveGood ? { goodExample: effectiveGood } : {}),
    ...(effectiveBad ? { badExample: effectiveBad } : {}),
    ...(effectiveBad ? { mustMatch: [effectiveBad] } : {}),
    ...(effectiveGood ? { mustNotMatch: [effectiveGood] } : {}),
    source: 'project',
    createdAt: new Date().toISOString()
  };

  return { rule, explanation };
}

export async function compileNaturalLanguageRule(
  req: CompileRuleRequest
): Promise<CompileRuleResponse> {
  if (!req.naturalLanguage || !req.naturalLanguage.trim()) {
    throw new Error('naturalLanguage rule text is required');
  }

  if (req.provider === 'heuristic') {
    return compileRuleHeuristically(req);
  }

  const systemPrompt = [
    'You are PrismReview Rule Compiler for Angular & TypeScript teams.',
    'Convert a team lead natural-language rule (Vietnamese or English) into a structured ReviewRule JSON matching the schema.',
    'Decision policy:',
    '- Prefer `engine: "ast-regex"` with a clean, safe JavaScript RegExp `pattern` (NO nested quantifiers / ReDoS, NO match-all `.*`) whenever the rule can be matched deterministically on code lines (e.g. forbidden API, import, decorator, naming pattern).',
    '- Use `engine: "structure"` for folder placement / file naming conventions, and ALWAYS populate `allowedPaths` and/or `disallowedPaths` globs (e.g. `**/shared/constants/**`, `**/features/**`), plus optional `pattern` if checking a specific declaration.',
    '- Use `engine: "ai-scoped"` with focused technical `triggers` (ASCII API/symbol keywords only, no stop words) and `promptInstruction` ONLY when semantic understanding is required.',
    '- Populate `excludeGlobs` when spec/test/legacy files should be excluded.',
    '- Provide realistic Angular `goodExample` and `badExample` snippets.',
    '- Rule `id` must be lowercase kebab-case starting with `custom-`.'
  ].join('\n');

  const userPrompt = [
    `Natural language rule: "${req.naturalLanguage.trim()}"`,
    req.sampleCode ? `\nSample code provided by user:\n\`\`\`\n${req.sampleCode}\n\`\`\`` : ''
  ].join('\n');

  try {
    const callOpts = {
      repoPath: req.repoPath,
      systemPrompt,
      userPrompt,
      schema: COMPILE_RULE_SCHEMA as unknown as Record<string, unknown>,
      timeoutMs: 90_000
    };

    const res =
      req.provider === 'claude-cli'
        ? await runClaudeStructured<CompiledRulePayload>(callOpts)
        : await runCodexStructured<CompiledRulePayload>(callOpts);

    const payload = res.data;
    if (!payload?.rule?.name || !payload?.rule?.id) {
      throw new Error('AI compiler returned incomplete rule structure');
    }

    let engine: RuleEngineKind = payload.rule.engine;
    let pattern = payload.rule.pattern?.trim() || undefined;
    let allowedPaths =
      Array.isArray(payload.rule.allowedPaths) && payload.rule.allowedPaths.length > 0
        ? payload.rule.allowedPaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
        : undefined;
    let disallowedPaths =
      Array.isArray(payload.rule.disallowedPaths) && payload.rule.disallowedPaths.length > 0
        ? payload.rule.disallowedPaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
        : undefined;
    let safetyNote = '';

    if (pattern) {
      const safety = checkRegexSafety(pattern);
      if (!safety.safe || !isValidRegex(pattern)) {
        safetyNote = ` (Regex safety fallback: ${safety.warning ?? 'invalid regex'})`;
        pattern = undefined;
        if (engine === 'ast-regex') {
          engine = 'ai-scoped';
        }
      }
    } else if (engine === 'ast-regex') {
      engine = 'ai-scoped';
    }

    // Never emit a dead structure rule lacking allowedPaths/disallowedPaths
    if (engine === 'structure' && !allowedPaths?.length && !disallowedPaths?.length) {
      const inferred = extractStructurePaths(req.naturalLanguage);
      if (inferred.allowedPaths.length > 0) allowedPaths = inferred.allowedPaths;
      if (inferred.disallowedPaths.length > 0) disallowedPaths = inferred.disallowedPaths;
      if (!allowedPaths?.length && !disallowedPaths?.length) {
        engine = 'ai-scoped';
        safetyNote += ' (Converted empty structure rule to ai-scoped.)';
      }
    }

    const sanitizedId = payload.rule.id
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');

    const excludeGlobs =
      Array.isArray(payload.rule.excludeGlobs) && payload.rule.excludeGlobs.length > 0
        ? payload.rule.excludeGlobs.filter((g) => typeof g === 'string' && g.trim().length > 0)
        : undefined;
    const goodExample = payload.rule.goodExample?.trim() || undefined;
    const badExample = payload.rule.badExample?.trim() || undefined;

    const rule: ReviewRule = {
      id: sanitizedId || slugifyRuleId(req.naturalLanguage),
      name: payload.rule.name.trim(),
      description: payload.rule.description?.trim() || req.naturalLanguage.trim(),
      enabled: true,
      engine,
      category: payload.rule.category,
      severity: payload.rule.severity,
      globs:
        Array.isArray(payload.rule.globs) && payload.rule.globs.length > 0
          ? payload.rule.globs
          : ['**/*.ts'],
      ...(excludeGlobs ? { excludeGlobs } : {}),
      ...(pattern ? { pattern } : {}),
      ...(allowedPaths ? { allowedPaths } : {}),
      ...(disallowedPaths ? { disallowedPaths } : {}),
      ...(Array.isArray(payload.rule.triggers) && payload.rule.triggers.length > 0
        ? { triggers: payload.rule.triggers }
        : {}),
      ...(payload.rule.promptInstruction
        ? { promptInstruction: payload.rule.promptInstruction.trim() }
        : engine === 'ai-scoped'
          ? {
              promptInstruction: `Enforce this team standard strictly: ${req.naturalLanguage.trim()}.`
            }
          : {}),
      ...(goodExample ? { goodExample } : {}),
      ...(badExample ? { badExample } : {}),
      ...(badExample ? { mustMatch: [badExample] } : {}),
      ...(goodExample ? { mustNotMatch: [goodExample] } : {}),
      source: 'project',
      createdAt: new Date().toISOString()
    };

    return {
      rule,
      explanation: `${payload.explanation?.trim() || `Compiled with ${req.provider} into an ${rule.engine} rule.`}${safetyNote}`
    };
  } catch (err) {
    const fallback = compileRuleHeuristically(req);
    const reason = err instanceof Error ? err.message : String(err);
    return {
      rule: fallback.rule,
      explanation: `${fallback.explanation} (Fallback from ${req.provider}: ${reason.slice(0, 140)})`
    };
  }
}
