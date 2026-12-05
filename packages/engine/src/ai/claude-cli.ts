import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  CliExecutionError,
  RateLimitError,
  extractJsonFromText,
  isRateLimitText,
  type AiStructuredCallOptions,
  type AiStructuredCallResult
} from './provider.js';

const DEFAULT_TIMEOUT_MS = 180_000;

interface ClaudeJsonEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  error?: string;
}

export async function runClaudeStructured<T>(
  opts: AiStructuredCallOptions
): Promise<AiStructuredCallResult<T>> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (opts.signal?.aborted) {
    throw new Error('Claude CLI call aborted before start');
  }

  const args = [
    '-p',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(opts.schema),
    '--no-session-persistence',
    '--permission-prompts',
    'none',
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
      env: process.env
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const terminateChild = () => {
      if (!child.killed) {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (!child.killed) {
            child.kill('SIGKILL');
          }
        }, 2_000);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      terminateChild();
      cleanup();
      reject(new Error('Claude CLI execution aborted'));
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      settled = true;
      terminateChild();
      cleanup();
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
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new CliExecutionError('claude-cli', `Failed to spawn claude CLI: ${err.message}`, {
          exitCode: null,
          stderr: stderrBuf,
          stdout: stdoutBuf
        })
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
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
  if (parsedEnvelope && typeof parsedEnvelope === 'object' && !Array.isArray(parsedEnvelope)) {
    const env = parsedEnvelope as ClaudeJsonEnvelope;
    if (env.is_error === true) {
      const msg = String(env.result ?? env.error ?? 'Unknown Claude CLI error');
      if (isRateLimitText(msg) || isRateLimitText(stderr)) {
        throw new RateLimitError('claude-cli', `Claude Code CLI rate limit: ${msg.slice(0, 300)}`, {
          rawOutput: combined
        });
      }
      throw new CliExecutionError('claude-cli', `Claude CLI error: ${msg.slice(0, 300)}`, {
        exitCode,
        stderr,
        stdout
      });
    }

    if (env.structured_output !== undefined && env.structured_output !== null) {
      data = env.structured_output as T;
    } else if (typeof env.result === 'string') {
      data = extractJsonFromText(env.result) as T;
    } else if (env.result && typeof env.result === 'object') {
      data = env.result as T;
    } else {
      data = parsedEnvelope as T;
    }
  } else {
    data = parsedEnvelope as T;
  }

  return {
    data,
    rawText: stdout,
    durationMs: Date.now() - startedAt,
    provider: 'claude-cli'
  };
}
