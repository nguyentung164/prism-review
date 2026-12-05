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
    pattern?: string;
    triggers?: string[];
    promptInstruction?: string;
    goodExample?: string;
    badExample?: string;
  };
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
  } else if (backtickMatch && /(cấm|không dùng|forbid|ban|avoid|never use|prohibit)/i.test(lower)) {
    const escaped = backtickMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    engine = 'ast-regex';
    category = category === 'ai-logic' ? 'ast' : category;
    pattern = `\\b${escaped}\\b`;
    badExample = `// Violates rule\n${backtickMatch[1]}(...)`;
    explanation = `Compiled into a deterministic ast-regex rule matching \`${backtickMatch[1]}\`.`;
  } else if (category === 'structure') {
    engine = 'structure';
    explanation =
      'Compiled into a project structure rule. Placement and architecture constraints will be checked against file paths and Repo DNA.';
  } else {
    engine = 'ai-scoped';
    explanation =
      'This rule involves semantic judgment, so it was compiled into a scoped AI auditor rule (runs only on matching files/triggers).';
  }

  // Extract triggers from meaningful words / identifiers
  const triggers = Array.from(
    new Set(
      text
        .split(/[^a-zA-Z0-9_$.]+/)
        .filter((w) => w.length >= 4 && /^[a-zA-Z]/.test(w))
        .slice(0, 8)
    )
  );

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
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(engine === 'ai-scoped'
      ? {
          promptInstruction: `Enforce this team standard strictly: ${text}. Only flag clear violations with exact line numbers and a concrete fix.`
        }
      : {}),
    ...(goodExample ? { goodExample } : {}),
    ...(badExample ? { badExample } : req.sampleCode ? { badExample: req.sampleCode } : {}),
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
    '- Prefer `engine: "ast-regex"` with a clean, safe JavaScript RegExp `pattern` whenever the rule can be matched deterministically on code lines (e.g. forbidden API, import, decorator, naming pattern).',
    '- Use `engine: "structure"` for folder placement / file naming conventions.',
    '- Use `engine: "ai-scoped"` with focused `triggers` and `promptInstruction` ONLY when semantic understanding is required.',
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
    let pattern = payload.rule.pattern;
    if (engine === 'ast-regex') {
      if (!pattern || !isValidRegex(pattern)) {
        engine = 'ai-scoped';
        pattern = undefined;
      }
    }

    const sanitizedId = payload.rule.id
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');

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
      ...(pattern ? { pattern } : {}),
      ...(Array.isArray(payload.rule.triggers) && payload.rule.triggers.length > 0
        ? { triggers: payload.rule.triggers }
        : {}),
      ...(payload.rule.promptInstruction
        ? { promptInstruction: payload.rule.promptInstruction.trim() }
        : {}),
      ...(payload.rule.goodExample ? { goodExample: payload.rule.goodExample.trim() } : {}),
      ...(payload.rule.badExample ? { badExample: payload.rule.badExample.trim() } : {}),
      source: 'project',
      createdAt: new Date().toISOString()
    };

    return {
      rule,
      explanation:
        payload.explanation?.trim() ||
        `Compiled with ${req.provider} into an ${rule.engine} rule.`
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
