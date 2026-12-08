import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  CliExecutionError,
  RateLimitError,
  extractJsonFromText,
  isRateLimitText,
  type AiCallUsageMetrics,
  type AiStructuredCallOptions,
  type AiStructuredCallResult
} from './provider.js';
import { estimateTokensFromText } from './pricing.js';

const DEFAULT_TIMEOUT_MS = 180_000;

interface ClaudeJsonEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  error?: string;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      costUSD?: number;
    }
  >;
}

export async function runClaudeStructured<T>(
  opts: AiStructuredCallOptions
): Promise<AiStructuredCallResult<T>> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (opts.signal?.aborted) {
    throw new Error('Claude CLI call aborted before start');
  }

  const lean = opts.leanCliFlags !== false;
  const args = [
    '-p',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(opts.schema),
    '--no-session-persistence',
    '--permission-prompts',
    'none',
    ...(lean
      ? [
          '--tools',
          '',
          '--strict-mcp-config',
          '--disable-slash-commands',
          '--setting-sources',
          ''
        ]
      : []),
    ...(opts.effort ? ['--effort', opts.effort] : []),
    '--system-prompt',
    opts.systemPrompt,
    ...(opts.model ? ['--model', opts.model] : [])
  ];

  const cwd = fs.existsSync(opts.repoPath) ? opts.repoPath : process.cwd();

  const { stdout, stderr, exitCode } = await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
  }>((resolve, reject) => {
    const child = spawn('claude', args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
      windowsHide: true,
      shell: process.platform === 'win32'
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanupWaiters = () => {
      clearTimeout(timeoutHandle);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const isChildAlive = () => child.exitCode === null && child.signalCode === null;

    const terminateChild = () => {
      if (!isChildAlive()) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore if already exited
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (isChildAlive()) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore if already exited
            }
          }
        }, 2_000);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupWaiters();
      terminateChild();
      reject(new Error('Claude CLI execution aborted'));
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupWaiters();
      terminateChild();
      reject(
        new CliExecutionError(
          'claude-cli',
          `Claude CLI timed out after ${timeoutMs}ms`,
          { exitCode: null, stderr: stderrBuf, stdout: stdoutBuf }
        )
      );
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
    });

    child.on('error', (err) => {
      clearKillTimer();
      if (settled) return;
      settled = true;
      cleanupWaiters();
      reject(
        new CliExecutionError('claude-cli', `Failed to spawn claude CLI: ${err.message}`, {
          exitCode: null,
          stderr: stderrBuf,
          stdout: stdoutBuf
        })
      );
    });

    child.on('close', (code) => {
      clearKillTimer();
      if (settled) return;
      settled = true;
      cleanupWaiters();
      resolve({ stdout: stdoutBuf, stderr: stderrBuf, exitCode: code });
    });

    child.stdin.on('error', () => {
      // ignore EPIPE if child closed stdin early
    });
    child.stdin.write(opts.userPrompt);
    child.stdin.end();
  });

  const combined = `${stderr}\n${stdout}`;
  if (exitCode !== 0) {
    if (isRateLimitText(combined)) {
      throw new RateLimitError(
        'claude-cli',
        `Claude Code CLI rate limit / quota reached: ${(stderr || stdout).trim().slice(0, 300)}`,
        { rawOutput: combined }
      );
    }
    throw new CliExecutionError(
      'claude-cli',
      `Claude CLI exited with code ${exitCode}: ${(stderr || stdout).trim().slice(0, 300)}`,
      { exitCode, stderr, stdout }
    );
  }

  let parsedEnvelope: unknown;
  try {
    parsedEnvelope = extractJsonFromText(stdout);
  } catch (err) {
    if (isRateLimitText(combined)) {
      throw new RateLimitError(
        'claude-cli',
        `Claude Code CLI rate limit detected: ${combined.trim().slice(0, 300)}`,
        { rawOutput: combined }
      );
    }
    throw new CliExecutionError(
      'claude-cli',
      `Failed to parse Claude CLI JSON output: ${(err as Error).message}`,
      { exitCode, stderr, stdout }
    );
  }

  let data: T;
  let usage: AiCallUsageMetrics | null = null;
  if (parsedEnvelope && typeof parsedEnvelope === 'object' && !Array.isArray(parsedEnvelope)) {
    const env = parsedEnvelope as ClaudeJsonEnvelope;
    const isErrorSubtype =
      typeof env.subtype === 'string' &&
      (env.subtype.startsWith('error_') || env.subtype === 'error');
    if (env.is_error === true || isErrorSubtype) {
      const msg = String(
        env.result ??
          env.error ??
          (env.subtype ? `Claude CLI terminated with subtype=${env.subtype}` : 'Unknown Claude CLI error')
      );
      if (isRateLimitText(msg) || isRateLimitText(stderr)) {
        throw new RateLimitError('claude-cli', `Claude Code CLI rate limit: ${msg.slice(0, 300)}`, {
          rawOutput: combined
        });
      }
      throw new CliExecutionError(
        'claude-cli',
        `Claude CLI error (${env.subtype ?? 'is_error'}): ${msg.slice(0, 300)}`,
        {
          exitCode,
          stderr,
          stdout
        }
      );
    }

    if (env.usage && (typeof env.usage.input_tokens === 'number' || typeof env.usage.output_tokens === 'number')) {
      const modelKeys = env.modelUsage ? Object.keys(env.modelUsage) : [];
      const cacheWriteTokens = Math.max(0, Number(env.usage.cache_creation_input_tokens ?? 0));
      usage = {
        inputTokens: Math.max(0, Number(env.usage.input_tokens ?? 0)),
        outputTokens: Math.max(0, Number(env.usage.output_tokens ?? 0)),
        cacheReadTokens: Math.max(0, Number(env.usage.cache_read_input_tokens ?? 0)),
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        ...(typeof env.total_cost_usd === 'number' && Number.isFinite(env.total_cost_usd)
          ? { costUsd: env.total_cost_usd }
          : {}),
        model: opts.model || modelKeys[0] || 'claude-sonnet',
        estimatedOnly: false
      };
    }

    if (env.structured_output !== undefined && env.structured_output !== null) {
      data = env.structured_output as T;
    } else if (typeof env.result === 'string') {
      try {
        data = extractJsonFromText(env.result) as T;
      } catch (err) {
        if (isRateLimitText(env.result) || isRateLimitText(stderr)) {
          throw new RateLimitError(
            'claude-cli',
            `Claude Code CLI rate limit detected in result: ${env.result.trim().slice(0, 300)}`,
            { rawOutput: combined }
          );
        }
        throw new CliExecutionError(
          'claude-cli',
          `Failed to parse Claude CLI result payload: ${(err as Error).message}`,
          { exitCode, stderr, stdout }
        );
      }
    } else if (env.result && typeof env.result === 'object') {
      data = env.result as T;
    } else if (env.type === 'result' || typeof env.subtype === 'string') {
      // NEVER return a raw Claude CLI result envelope lacking structured_output/result as valid data!
      if (isRateLimitText(combined)) {
        throw new RateLimitError(
          'claude-cli',
          `Claude Code CLI rate limit (missing result payload): ${combined.trim().slice(0, 300)}`,
          { rawOutput: combined }
        );
      }
      throw new CliExecutionError(
        'claude-cli',
        `Claude CLI returned an incomplete envelope (${env.subtype ?? env.type ?? 'unknown'}) with no structured_output or result`,
        { exitCode, stderr, stdout }
      );
    } else {
      data = parsedEnvelope as T;
    }
  } else {
    data = parsedEnvelope as T;
  }

  if (!usage) {
    usage = {
      inputTokens: estimateTokensFromText(opts.systemPrompt) + estimateTokensFromText(opts.userPrompt),
      outputTokens: estimateTokensFromText(stdout),
      cacheReadTokens: 0,
      model: opts.model || 'claude-sonnet',
      estimatedOnly: true
    };
  }

  return {
    data,
    rawText: stdout,
    durationMs: Date.now() - startedAt,
    provider: 'claude-cli',
    usage
  };
}
