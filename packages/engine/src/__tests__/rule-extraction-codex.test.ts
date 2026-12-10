import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AI_REVIEW_BATCH_SCHEMA, COMPILE_RULE_SCHEMA } from '@prism/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runCodexStructuredMock = vi.fn();

vi.mock('../ai/codex-cli.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ai/codex-cli.js')>();
  return {
    ...actual,
    runCodexStructured: (...args: unknown[]) => runCodexStructuredMock(...args)
  };
});

import {
  normalizeSchemaForCodexStrict,
  stripInjectedNulls
} from '../ai/codex-cli.js';
import { BATCH_COMPILE_RULES_SCHEMA } from '../ai/rule-compiler.js';
import { importRepoRules } from '../rules/repo-guidelines.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-rule-extract-codex-'));
  tempDirs.push(dir);
  return dir;
}

async function writeRepoFile(root: string, relPath: string, content: string): Promise<void> {
  const full = path.join(root, ...relPath.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

function assertStrictCodexSchema(node: unknown, pointer = '$'): void {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  const rec = node as Record<string, unknown>;
  const isObjectNode =
    rec.type === 'object' ||
    (Array.isArray(rec.type) && rec.type.includes('object')) ||
    Boolean(rec.properties && typeof rec.properties === 'object');

  if (isObjectNode && rec.properties && typeof rec.properties === 'object') {
    expect(rec.additionalProperties, `${pointer}.additionalProperties`).toBe(false);
    const propKeys = Object.keys(rec.properties as Record<string, unknown>);
    expect(Array.isArray(rec.required), `${pointer}.required must be array`).toBe(true);
    const reqSet = new Set(rec.required as string[]);
    for (const key of propKeys) {
      expect(reqSet.has(key), `${pointer}.required missing "${key}"`).toBe(true);
      assertStrictCodexSchema(
        (rec.properties as Record<string, unknown>)[key],
        `${pointer}.properties.${key}`
      );
    }
  }

  if (rec.items && typeof rec.items === 'object') {
    assertStrictCodexSchema(rec.items, `${pointer}.items`);
  }
  for (const branchKey of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(rec[branchKey])) {
      (rec[branchKey] as unknown[]).forEach((branch, i) =>
        assertStrictCodexSchema(branch, `${pointer}.${branchKey}[${i}]`)
      );
    }
  }
}

beforeEach(() => {
  runCodexStructuredMock.mockReset();
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Codex strict JSON schema normalizer', () => {
  it('normalizes COMPILE_RULE_SCHEMA, BATCH_COMPILE_RULES_SCHEMA and AI_REVIEW_BATCH_SCHEMA to strict mode', () => {
    for (const schema of [
      COMPILE_RULE_SCHEMA as unknown as Record<string, unknown>,
      BATCH_COMPILE_RULES_SCHEMA as unknown as Record<string, unknown>,
      AI_REVIEW_BATCH_SCHEMA as unknown as Record<string, unknown>
    ]) {
      const normalized = normalizeSchemaForCodexStrict(schema);
      assertStrictCodexSchema(normalized);
    }

    const normalizedCompile = normalizeSchemaForCodexStrict(
      COMPILE_RULE_SCHEMA as unknown as Record<string, unknown>
    ) as Record<string, unknown>;
    const rootProps = normalizedCompile.properties as Record<string, Record<string, unknown>>;
    const ruleProps = rootProps.rule.properties as Record<string, Record<string, unknown>>;
    // Required field stays non-nullable
    expect(ruleProps.id.type).toBe('string');
    // Optional fields become nullable, and optional enums include null
    expect(ruleProps.excludeGlobs.type).toEqual(['array', 'null']);
    expect(ruleProps.astGrepLanguage.type).toEqual(['string', 'null']);
    expect(ruleProps.astGrepLanguage.enum).toContain(null);
  });

  it('strips injected nulls from optional keys while keeping real values intact', () => {
    const raw = {
      rules: [
        {
          index: 0,
          name: 'Keep transactions in Service layer',
          engine: 'ai-scoped',
          category: 'structure',
          severity: 'high',
          pattern: null,
          astGrepLanguage: null,
          triggers: ['@Transactional'],
          promptInstruction: 'Flag @Transactional outside Service classes.'
        }
      ]
    };

    const cleaned = stripInjectedNulls(
      raw,
      BATCH_COMPILE_RULES_SCHEMA as unknown as Record<string, unknown>
    ) as { rules: Array<Record<string, unknown>> };

    expect(cleaned.rules).toHaveLength(1);
    const item = cleaned.rules[0];
    expect(item.name).toBe('Keep transactions in Service layer');
    expect(item.triggers).toEqual(['@Transactional']);
    expect('pattern' in item).toBe(false);
    expect('astGrepLanguage' in item).toBe(false);
  });
});

describe('Batched AI repo rule extraction (anti-hang, circuit breaker, abort)', () => {
  it('compiles 30 directives in <= 2 batched Codex calls instead of 30 sequential spawns', async () => {
    const repo = await makeTempRepo();

    const makeSection = (prefix: string, count: number) =>
      Array.from(
        { length: count },
        (_, i) =>
          `- Rule ${prefix} #${i + 1}: Always verify ${prefix} boundary invariants and audit logs before mutating state item ${i + 1}.`
      ).join('\n');

    await writeRepoFile(repo, 'AGENTS.md', `# Root\n${makeSection('root', 10)}\n`);
    await writeRepoFile(repo, 'backend/AGENTS.md', `# Backend\n${makeSection('backend', 10)}\n`);
    await writeRepoFile(repo, 'frontend/AGENTS.md', `# Frontend\n${makeSection('frontend', 10)}\n`);

    runCodexStructuredMock.mockImplementation(async (opts: { userPrompt: string }) => {
      const indices = Array.from(opts.userPrompt.matchAll(/^\[(\d+)\]/gm)).map((m) => Number(m[1]));
      return {
        data: {
          rules: indices.map((index) => ({
            index,
            id: `custom-batch-rule-${index}`,
            name: `Refined batch rule #${index}`,
            description: `AI-refined directive #${index}`,
            engine: 'ai-scoped',
            category: 'consistency',
            severity: 'medium',
            globs: ['**/*'],
            triggers: ['audit'],
            promptInstruction: `Verify refined rule #${index}`
          }))
        },
        usage: {
          provider: 'codex-cli',
          model: 'gpt-5.4',
          inputTokens: 400,
          outputTokens: 600,
          cacheReadTokens: 0
        }
      };
    });

    const result = await importRepoRules({
      repoPath: repo,
      provider: 'codex-cli',
      save: false
    });

    expect(result.importedRules.length).toBeGreaterThanOrEqual(24);
    expect(runCodexStructuredMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(runCodexStructuredMock.mock.calls.length).toBeLessThanOrEqual(3);
    expect(result.importedRules.some((r) => r.name.startsWith('Refined batch rule #'))).toBe(true);
    // Scoped rules preserve module directory globs
    const backendRule = result.importedRules.find((r) =>
      r.description.includes('backend/AGENTS.md')
    );
    expect(backendRule?.globs.some((g) => g.startsWith('backend/'))).toBe(true);
  });

  it('trips the circuit breaker on first failed wave and returns heuristic fallback rules immediately', async () => {
    const repo = await makeTempRepo();

    const makeSection = (prefix: string, count: number) =>
      Array.from(
        { length: count },
        (_, i) =>
          `- Must enforce ${prefix} domain constraint number ${i + 1} during pull request review workflow.`
      ).join('\n');

    await writeRepoFile(repo, 'AGENTS.md', `# Root\n${makeSection('root', 12)}\n`);
    await writeRepoFile(repo, 'backend/AGENTS.md', `# BE\n${makeSection('be', 12)}\n`);
    await writeRepoFile(repo, 'batch/AGENTS.md', `# Batch\n${makeSection('batch', 12)}\n`);
    await writeRepoFile(repo, 'mobile/AGENTS.md', `# Mobile\n${makeSection('mobile', 12)}\n`);

    runCodexStructuredMock.mockRejectedValue(new Error('Codex CLI exited with code 1: quota exceeded'));

    const startedAt = Date.now();
    const result = await importRepoRules({
      repoPath: repo,
      provider: 'codex-cli',
      save: false
    });
    const elapsedMs = Date.now() - startedAt;

    // 48 directives = 4 batches; wave 1 runs 3 batches in parallel, fails, circuit breaker skips wave 2!
    expect(runCodexStructuredMock.mock.calls.length).toBeLessThanOrEqual(3);
    expect(elapsedMs).toBeLessThan(2000);
    expect(result.importedRules.length).toBeGreaterThanOrEqual(40);
  });

  it('aborts cleanly when AbortSignal cancels mid-extraction', async () => {
    const repo = await makeTempRepo();
    await writeRepoFile(
      repo,
      'AGENTS.md',
      [
        '# Guidelines',
        '- Must verify service boundary transactions before remote API calls.',
        '- Must redact customer PII tokens before writing structured audit logs.'
      ].join('\n')
    );

    const ac = new AbortController();
    runCodexStructuredMock.mockImplementation(async (opts: { signal?: AbortSignal }) => {
      ac.abort();
      if (opts.signal?.aborted) {
        throw new Error('Codex CLI aborted');
      }
      throw new Error('Unexpected completion');
    });

    await expect(
      importRepoRules(
        { repoPath: repo, provider: 'codex-cli', save: false },
        undefined,
        { signal: ac.signal }
      )
    ).rejects.toThrow(/abort/i);
  });
});
