import { CircuitBreaker } from "./circuit-breaker.js";

export interface LLMProvider {
  chat(req: { system: string; user: string; timeoutMs?: number }): Promise<string>;
}

export interface OpenAICompatibleProviderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchFn?: typeof fetch;
  /** 單次嘗試逾時（ms），預設 15000；chat() 可逐次覆寫 */
  timeoutMs?: number;
  /** 同時在途請求上限，預設 4 */
  maxConcurrency?: number;
  /** 429/5xx/網路錯誤/逾時的重試次數（不含首次），預設 2 */
  maxRetries?: number;
  /** 指數退避基準（ms），預設 200 */
  baseDelayMs?: number;
  /** 自帶熔斷器；未給則內建（門檻 5 次連續失敗、冷卻 30 秒） */
  circuitBreaker?: CircuitBreaker;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

/** 錯誤訊息永不含 apiKey 或回應內文 */
export class LLMProviderError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  readonly code: string;

  constructor(message: string, opts: { status?: number | null; retryable?: boolean; code?: string } = {}) {
    super(message);
    this.name = "LLMProviderError";
    this.status = opts.status ?? null;
    this.retryable = opts.retryable ?? false;
    this.code = opts.code ?? "LLM_ERROR";
  }
}

export class CircuitOpenError extends LLMProviderError {
  constructor() {
    super("LLM provider circuit breaker is open", { retryable: false, code: "CIRCUIT_OPEN" });
    this.name = "CircuitOpenError";
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** FIFO semaphore；release 時直接把名額交給下一位等待者，避免競態超額 */
class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.max && this.queue.length === 0) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    // 名額由 release() 直接移交，不再遞增 active
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

function parseRetryAfterMs(res: Response): number | null {
  try {
    const raw = res.headers?.get?.("retry-after");
    if (!raw) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(10_000, seconds * 1000);
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return Math.min(10_000, Math.max(0, at - Date.now()));
  } catch {
    // header 讀取失敗不影響重試
  }
  return null;
}

function extractContent(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = (choices[0] as { message?: unknown } | null)?.message;
  if (typeof message !== "object" || message === null) return null;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((part) =>
        typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
          ? ((part as { text: string }).text as string)
          : "",
      )
      .join("");
    return parts.length > 0 ? parts : null;
  }
  return null;
}

export function createOpenAICompatibleProvider(opts: OpenAICompatibleProviderOptions): LLMProvider {
  const baseUrl = (opts.baseUrl ?? "").trim().replace(/\/+$/, "");
  const apiKey = opts.apiKey ?? "";
  const model = (opts.model ?? "").trim();
  if (!baseUrl) throw new LLMProviderError("LLM baseUrl is required", { code: "CONFIG" });
  if (!apiKey) throw new LLMProviderError("LLM apiKey is required", { code: "CONFIG" });
  if (!model) throw new LLMProviderError("LLM model is required", { code: "CONFIG" });

  const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  // DeepSeek 現行模型（deepseek-flash）thinking 預設開啟：本系統只要結構化 JSON 評估，
  // 關閉 thinking 可避免推理 token 成本/延遲與 temperature 被忽略。thinking 是
  // DeepSeek 專屬參數，只對官方主機送出，其他 OpenAI-compatible 供應商 payload 不變。
  const isDeepSeekOfficial = (() => {
    try {
      return new URL(baseUrl).hostname === "api.deepseek.com";
    } catch {
      return false;
    }
  })();
  const fetchFn = opts.fetchFn ?? fetch;
  const defaultTimeoutMs = Math.max(1, opts.timeoutMs ?? 15_000);
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? 2));
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? 200);
  const sleepFn = opts.sleepFn ?? defaultSleep;
  const semaphore = new Semaphore(Math.max(1, Math.floor(opts.maxConcurrency ?? 4) || 1));
  const breaker =
    opts.circuitBreaker ??
    new CircuitBreaker({
      failureThreshold: opts.circuitFailureThreshold ?? 5,
      cooldownMs: opts.circuitCooldownMs ?? 30_000,
      ...(opts.nowFn ? { nowFn: opts.nowFn } : {}),
    });

  /** 保險：任何錯誤訊息若意外含 apiKey，一律遮掉 */
  const sanitize = (message: string): string =>
    apiKey ? message.split(apiKey).join("[redacted]") : message;

  async function attemptOnce(system: string, user: string, timeoutMs: number): Promise<string> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new LLMProviderError(`LLM request timed out after ${timeoutMs}ms`, {
          retryable: true,
          code: "TIMEOUT",
        }));
      }, timeoutMs);
    });

    let res: Response;
    try {
      // 即使 fetchFn 忽略 AbortSignal，race 也保證逾時能結束等待
      res = await Promise.race([
        fetchFn(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
            temperature: 0,
            response_format: { type: "json_object" },
            ...(isDeepSeekOfficial ? { thinking: { type: "disabled" } } : {}),
          }),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
    } catch (err) {
      if (err instanceof LLMProviderError) throw err;
      if (controller.signal.aborted) {
        throw new LLMProviderError(`LLM request timed out after ${timeoutMs}ms`, {
          retryable: true,
          code: "TIMEOUT",
        });
      }
      const detail = err instanceof Error ? err.message : "unknown network error";
      throw new LLMProviderError(sanitize(`LLM network error: ${detail}`), {
        retryable: true,
        code: "NETWORK",
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      const err = new LLMProviderError(`LLM provider request failed (status ${res.status})`, {
        status: res.status,
        retryable,
        code: res.status === 429 ? "RATE_LIMITED" : "HTTP_ERROR",
      });
      const retryAfterMs = parseRetryAfterMs(res);
      if (retryAfterMs !== null) {
        (err as LLMProviderError & { retryAfterMs?: number }).retryAfterMs = retryAfterMs;
      }
      throw err;
    }

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new LLMProviderError("LLM provider returned malformed JSON", {
        retryable: true,
        code: "MALFORMED_RESPONSE",
      });
    }
    const content = extractContent(data);
    if (content === null) {
      throw new LLMProviderError("LLM provider response missing message content", {
        retryable: true,
        code: "MALFORMED_RESPONSE",
      });
    }
    return content;
  }

  return {
    async chat(req) {
      const timeoutMs = Math.max(1, req.timeoutMs ?? defaultTimeoutMs);
      let lastError: LLMProviderError | null = null;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (!breaker.canExecute()) throw new CircuitOpenError();
        await semaphore.acquire();
        try {
          // 排隊期間熔斷器可能已 open，進場前再確認一次（快速失敗，不打網路）
          if (!breaker.canExecute()) throw new CircuitOpenError();
          const content = await attemptOnce(req.system, req.user, timeoutMs);
          breaker.recordSuccess();
          return content;
        } catch (err) {
          if (err instanceof CircuitOpenError) throw err;
          const providerError =
            err instanceof LLMProviderError
              ? err
              : new LLMProviderError(sanitize(err instanceof Error ? err.message : "LLM request failed"), {
                  retryable: true,
                  code: "UNKNOWN",
                });
          breaker.recordFailure();
          lastError = providerError;
          if (!providerError.retryable || attempt >= maxRetries) throw providerError;
        } finally {
          semaphore.release();
        }

        const backoff = Math.min(5_000, baseDelayMs * 2 ** attempt);
        const retryAfterMs = (lastError as (LLMProviderError & { retryAfterMs?: number }) | null)?.retryAfterMs;
        await sleepFn(Math.max(backoff, retryAfterMs ?? 0));
      }

      throw lastError ?? new LLMProviderError("LLM request failed", { code: "UNKNOWN" });
    },
  };
}

export interface ProviderEnv {
  AI_BASE_URL?: string;
  AI_API_KEY?: string;
  AI_MODEL?: string;
  AI_TIMEOUT_MS?: string | number;
  AI_MAX_CONCURRENCY?: string | number;
  [key: string]: unknown;
}

function toPositiveInt(value: string | number | undefined, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * 有 AI_API_KEY 才建立 provider，否則回 null（呼叫端走降級/fail-safe 路徑）。
 * env 可為 process.env 或 shared parseEnv() 的結果。
 */
export function createProviderFromEnv(
  env: ProviderEnv = process.env as ProviderEnv,
  overrides: Partial<OpenAICompatibleProviderOptions> = {},
): LLMProvider | null {
  const apiKey = typeof env?.AI_API_KEY === "string" ? env.AI_API_KEY.trim() : "";
  if (!apiKey && !overrides.apiKey) return null;
  return createOpenAICompatibleProvider({
    baseUrl: typeof env?.AI_BASE_URL === "string" && env.AI_BASE_URL.trim() ? env.AI_BASE_URL : "https://api.deepseek.com",
    apiKey,
    model: typeof env?.AI_MODEL === "string" && env.AI_MODEL.trim() ? env.AI_MODEL : "deepseek-flash",
    timeoutMs: toPositiveInt(env?.AI_TIMEOUT_MS, 15_000),
    maxConcurrency: toPositiveInt(env?.AI_MAX_CONCURRENCY, 4),
    ...overrides,
  });
}
