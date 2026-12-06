export type AiCliProvider = 'claude-cli' | 'codex-cli';
export type AiReasoningEffort = 'low' | 'medium' | 'high';

export interface AiStructuredCallOptions {
  repoPath: string;
  systemPrompt: string;
  userPrompt: string;
  schema: Record<string, unknown>;
  model?: string;
  effort?: AiReasoningEffort;
  /** Disable default CLI tools, MCP servers, slash commands & user settings to save 10K-25K tokens/call (default true) */
  leanCliFlags?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AiCallUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd?: number;
  model?: string;
  estimatedOnly?: boolean;
}

export interface AiStructuredCallResult<T> {
  data: T;
  rawText: string;
  durationMs: number;
  provider: AiCliProvider;
  usage: AiCallUsageMetrics;
}

export class RateLimitError extends Error {
  public readonly provider: AiCliProvider;
  public readonly retryAfterMs?: number;
  public readonly rawOutput?: string;

  constructor(
    provider: AiCliProvider,
    message: string,
    opts?: { retryAfterMs?: number; rawOutput?: string }
  ) {
    super(message);
    this.name = 'RateLimitError';
    this.provider = provider;
    this.retryAfterMs = opts?.retryAfterMs;
    this.rawOutput = opts?.rawOutput;
  }
}

export class CliExecutionError extends Error {
  public readonly provider: AiCliProvider;
  public readonly exitCode: number | null;
  public readonly stderr: string;
  public readonly stdout: string;

  constructor(
    provider: AiCliProvider,
    message: string,
    opts: { exitCode: number | null; stderr: string; stdout: string }
  ) {
    super(message);
    this.name = 'CliExecutionError';
    this.provider = provider;
    this.exitCode = opts.exitCode;
    this.stderr = opts.stderr;
    this.stdout = opts.stdout;
  }
}

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /rate[\s_-]?limit/i,
  /\b429\b/,
  /too many requests/i,
  /quota[\s_-]?(exceeded|reached|limit|exhausted)?/i,
  /usage limit/i,
  /limit reached/i,
  /hit your limit/i,
  /weekly limit/i,
  /session limit/i,
  /5-hour limit/i,
  /overloaded/i,
  /at capacity/i,
  /insufficient capacity/i,
  /capacity[\s_-]?limit/i,
  /credit balance is too low/i
];

export function isRateLimitText(text: string): boolean {
  if (!text) return false;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(text));
}

export function extractJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Empty output from AI CLI');
  }

  // 1. Direct JSON parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue to fallbacks
  }

  // 2. Fenced JSON code block ```json ... ``` or ``` ... ```
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const candidate = fenceMatch[1].trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try next fenced block
    }
  }

  // 3. Balanced outermost JSON object or array scan
  const startObj = trimmed.indexOf('{');
  const startArr = trimmed.indexOf('[');
  let startIdx = -1;
  let openChar = '{';
  let closeChar = '}';

  if (startObj !== -1 && (startArr === -1 || startObj < startArr)) {
    startIdx = startObj;
    openChar = '{';
    closeChar = '}';
  } else if (startArr !== -1) {
    startIdx = startArr;
    openChar = '[';
    closeChar = ']';
  }

  if (startIdx !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) {
          const slice = trimmed.slice(startIdx, i + 1);
          try {
            return JSON.parse(slice);
          } catch {
            break;
          }
        }
      }
    }
  }

  throw new Error(`Could not extract valid JSON from AI CLI output: ${trimmed.slice(0, 240)}`);
}
