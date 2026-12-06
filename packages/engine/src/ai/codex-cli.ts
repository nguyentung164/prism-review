import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

interface CodexJsonlParsed {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  hasUsage: boolean;
  lastAgentMessage: string;
}

export function parseCodexJsonlEvents(stdout: string): CodexJsonlParsed {
  const result: CodexJsonlParsed = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    hasUsage: false,
    lastAgentMessage: ''
  };
  if (!stdout) return result;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as {
        type?: string;
        item?: { type?: string; text?: string };
        usage?: {
          input_tokens?: number;
          cached_input_tokens?: number;
          cache_write_input_tokens?: number;
          output_tokens?: number;
        };
      };
      if (
        ev.type === 'item.completed' &&
        ev.item?.type === 'agent_message' &&
        typeof ev.item.text === 'string' &&
        ev.item.text.trim().length > 0
      ) {
        result.lastAgentMessage = ev.item.text.trim();
      }
      if (ev.type === 'turn.completed' && ev.usage) {
        const rawIn = Math.max(0, Number(ev.usage.input_tokens ?? 0));
        const cachedIn = Math.max(0, Number(ev.usage.cached_input_tokens ?? 0));
        const cacheWriteIn = Math.max(0, Number(ev.usage.cache_write_input_tokens ?? 0));
        const out = Math.max(0, Number(ev.usage.output_tokens ?? 0));
        // Codex input_tokens includes cached_input_tokens; billable non-cached input = rawIn - cachedIn - cacheWriteIn
        const nonCachedIn = Math.max(0, rawIn - cachedIn - cacheWriteIn);
        result.inputTokens += nonCachedIn;
        result.cacheReadTokens += cachedIn;
        result.cacheWriteTokens += cacheWriteIn;
        result.outputTokens += out;
        result.hasUsage = true;
      }
    } catch {
      // ignore non-JSON log lines
    }
  }
  return result;
}

function parseCodexTokensFromLog(text: string): number | null {
  if (!text) return null;
  const m = text.match(/tokens\s+used[\s:]+([\d,]+)/i);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup errors
  }
}

export async function runCodexStructured<T>(
  opts: AiStructuredCallOptions
): Promise<AiStructuredCallResult<T>> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (opts.signal?.aborted) {
    throw new Error('Codex CLI call aborted before start');
  }

  const runToken = crypto.randomUUID();
  const schemaPath = path.join(os.tmpdir(), `prism-codex-schema-${runToken}.json`);
  const outputPath = path.join(os.tmpdir(), `prism-codex-output-${runToken}.json`);

  fs.writeFileSync(schemaPath, JSON.stringify(opts.schema, null, 2), 'utf8');

  const cwd = fs.existsSync(opts.repoPath) ? opts.repoPath : process.cwd();
  const lean = opts.leanCliFlags !== false;
  const args = [
    'exec',
    '--ephemeral',
    '--sandbox',
    'read-only',
    ...(lean ? ['--ignore-user-config', '--ignore-rules'] : []),
    ...(opts.effort ? ['-c', `model_reasoning_effort="${opts.effort}"`] : []),
    '-C',
    cwd,
    '--skip-git-repo-check',
    '--json',
    '--output-schema',
    schemaPath,
    '-o',
    outputPath,
    ...(opts.model ? ['-m', opts.model] : []),
    '-'
  ];

  const fullPrompt = `${opts.systemPrompt}\n\n---\n\n${opts.userPrompt}`;

  try {
    const { stdout, stderr, exitCode } = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
    }>((resolve, reject) => {
      const child = spawn('codex', args, {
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
        reject(new Error('Codex CLI execution aborted'));
      };

      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutHandle = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupWaiters();
        terminateChild();
        reject(
          new CliExecutionError(
            'codex-cli',
            `Codex CLI timed out after ${timeoutMs}ms`,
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
          new CliExecutionError('codex-cli', `Failed to spawn codex CLI: ${err.message}`, {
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
      child.stdin.write(fullPrompt);
      child.stdin.end();
    });

    const combined = `${stderr}\n${stdout}`;
    if (exitCode !== 0) {
      if (isRateLimitText(combined)) {
        throw new RateLimitError(
          'codex-cli',
          `Codex CLI rate limit / quota reached: ${(stderr || stdout).trim().slice(0, 300)}`,
          { rawOutput: combined }
        );
      }
      throw new CliExecutionError(
        'codex-cli',
        `Codex CLI exited with code ${exitCode}: ${(stderr || stdout).trim().slice(0, 300)}`,
        { exitCode, stderr, stdout }
      );
    }

    const parsedJsonl = parseCodexJsonlEvents(stdout);

    let rawText = '';
    if (fs.existsSync(outputPath)) {
      rawText = fs.readFileSync(outputPath, 'utf8').trim();
    }
    if (!rawText && parsedJsonl.lastAgentMessage) {
      rawText = parsedJsonl.lastAgentMessage;
    }
    if (!rawText) {
      rawText = stdout.trim();
    }

    if (!rawText) {
      throw new CliExecutionError('codex-cli', 'Codex CLI returned empty output', {
        exitCode,
        stderr,
        stdout
      });
    }

    let data: T;
    try {
      data = extractJsonFromText(rawText) as T;
    } catch (err) {
      if (isRateLimitText(combined) || isRateLimitText(rawText)) {
        throw new RateLimitError(
          'codex-cli',
          `Codex CLI rate limit detected: ${(stderr || rawText).trim().slice(0, 300)}`,
          { rawOutput: combined }
        );
      }
      throw new CliExecutionError(
        'codex-cli',
        `Failed to parse Codex CLI JSON output: ${(err as Error).message}`,
        { exitCode, stderr, stdout }
      );
    }

    const estInput = estimateTokensFromText(fullPrompt);
    const estOutput = estimateTokensFromText(rawText);
    const reportedTotal = parseCodexTokensFromLog(stderr) ?? parseCodexTokensFromLog(stdout);
    const usage: AiCallUsageMetrics = parsedJsonl.hasUsage
      ? {
          inputTokens: parsedJsonl.inputTokens,
          outputTokens: parsedJsonl.outputTokens,
          cacheReadTokens: parsedJsonl.cacheReadTokens,
          ...(parsedJsonl.cacheWriteTokens > 0 ? { cacheWriteTokens: parsedJsonl.cacheWriteTokens } : {}),
          model: opts.model || 'codex-default',
          estimatedOnly: false
        }
      : reportedTotal
        ? {
            inputTokens: Math.max(0, reportedTotal - estOutput),
            outputTokens: Math.max(1, Math.min(estOutput, reportedTotal)),
            cacheReadTokens: 0,
            model: opts.model || 'codex-default',
            estimatedOnly: true
          }
        : {
            inputTokens: estInput,
            outputTokens: estOutput,
            cacheReadTokens: 0,
            model: opts.model || 'codex-default',
            estimatedOnly: true
          };

    return {
      data,
      rawText,
      durationMs: Date.now() - startedAt,
      provider: 'codex-cli',
      usage
    };
  } finally {
    safeUnlink(schemaPath);
    safeUnlink(outputPath);
  }
}
