import { describe, expect, it, vi } from "vitest";
import {
  CircuitBreaker,
  CircuitOpenError,
  createOpenAICompatibleProvider,
  createProviderFromEnv,
} from "../src/index.js";

const API_KEY = "sk-test-secret-key-do-not-leak";

function okResponse(content: string): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ choices: [{ message: { content } }] }),
  } as unknown as Response;
}

function errorResponse(status: number): Response {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    json: async () => ({ error: { message: "upstream error" } }),
  } as unknown as Response;
}

const noSleep = async () => {};

describe("createOpenAICompatibleProvider", () => {
  it("以 OpenAI 格式 POST /chat/completions 並回傳 content", async () => {
    const fetchFn = vi.fn(async () => okResponse('{"hello":1}'));
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1/",
      apiKey: API_KEY,
      model: "test-model",
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn: noSleep,
    });

    await expect(provider.chat({ system: "sys", user: "usr" })).resolves.toBe('{"hello":1}');

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://ai.example.com/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(init.body as string)).toEqual({
      model: "test-model",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "usr" },
      ],
      temperature: 0,
      response_format: { type: "json_object" },
    });
  });

  it("逾時：fetch 永不回應時以 AbortController + race 中止", async () => {
    const fetchFn = vi.fn(() => new Promise<Response>(() => {}));
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      timeoutMs: 20,
      maxRetries: 0,
      sleepFn: noSleep,
    });
    await expect(provider.chat({ system: "s", user: "u" })).rejects.toThrow(/timed out/i);
  });

  it("429 後指數退避重試並成功", async () => {
    const sleepFn = vi.fn(async () => {});
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(429))
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(okResponse("ok"));
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn,
      baseDelayMs: 100,
    });
    await expect(provider.chat({ system: "s", user: "u" })).resolves.toBe("ok");
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleepFn.mock.calls.map((call: [number]) => call[0])).toEqual([100, 200]);
  });

  it("5xx 持續失敗：重試耗盡後拋出含 status 的錯誤且不洩漏 apiKey", async () => {
    const fetchFn = vi.fn(async () => errorResponse(500));
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      maxRetries: 2,
      sleepFn: noSleep,
    });
    const err = (await provider.chat({ system: "s", user: "u" }).catch((e: unknown) => e)) as Error;
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(err.message).toContain("500");
    expect(err.message).not.toContain(API_KEY);
  });

  it("400 不重試", async () => {
    const fetchFn = vi.fn(async () => errorResponse(400));
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      maxRetries: 2,
      sleepFn: noSleep,
    });
    await expect(provider.chat({ system: "s", user: "u" })).rejects.toThrow(/400/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("網路錯誤訊息中的 apiKey 被遮罩", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error(`connect failed with key ${API_KEY}`);
    });
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      maxRetries: 0,
      sleepFn: noSleep,
    });
    const err = (await provider.chat({ system: "s", user: "u" }).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(API_KEY);
    expect(err.message).toContain("[redacted]");
  });

  it("畸形 JSON 回應視為可重試失敗", async () => {
    const bad = {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError("not json");
      },
    } as unknown as Response;
    const fetchFn = vi.fn(async () => bad);
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      maxRetries: 1,
      sleepFn: noSleep,
    });
    await expect(provider.chat({ system: "s", user: "u" })).rejects.toThrow(/malformed/i);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("429 持續失敗達門檻後熔斷 open 快速失敗，冷卻後 half-open 恢復", async () => {
    let now = 1_000_000;
    let failing = true;
    const fetchFn = vi.fn(async () => (failing ? errorResponse(429) : okResponse("recovered")));
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      maxRetries: 2,
      sleepFn: noSleep,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 1_000,
      nowFn: () => now,
    });

    await expect(provider.chat({ system: "s", user: "u" })).rejects.toThrow(/429/);
    expect(fetchFn).toHaveBeenCalledTimes(3);

    // 熔斷 open：不再打網路
    await expect(provider.chat({ system: "s", user: "u" })).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fetchFn).toHaveBeenCalledTimes(3);

    // 冷卻期滿 → half-open 試探成功 → closed
    now += 1_001;
    failing = false;
    await expect(provider.chat({ system: "s", user: "u" })).resolves.toBe("recovered");
    await expect(provider.chat({ system: "s", user: "u" })).resolves.toBe("recovered");
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it("併發上限 semaphore：同時在途不超過 maxConcurrency", async () => {
    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          resolvers.push(() => {
            active -= 1;
            resolve(okResponse("ok"));
          });
        }),
    );
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://ai.example.com/v1",
      apiKey: API_KEY,
      model: "m",
      fetchFn: fetchFn as unknown as typeof fetch,
      maxConcurrency: 2,
      maxRetries: 0,
      sleepFn: noSleep,
    });

    const pending = [0, 1, 2, 3].map(() => provider.chat({ system: "s", user: "u" }));
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    await tick();
    expect(resolvers).toHaveLength(2);
    for (let i = 0; i < 4; i += 1) {
      resolvers[i]?.();
      await tick();
    }
    await expect(Promise.all(pending)).resolves.toEqual(["ok", "ok", "ok", "ok"]);
    expect(maxActive).toBe(2);
  });
});

describe("CircuitBreaker", () => {
  it("closed → open → half-open → 失敗再 open → 成功回 closed", () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 500, nowFn: () => now });
    expect(breaker.state).toBe("closed");
    expect(breaker.canExecute()).toBe(true);

    breaker.recordFailure();
    expect(breaker.state).toBe("closed");
    breaker.recordFailure();
    expect(breaker.state).toBe("open");
    expect(breaker.canExecute()).toBe(false);

    now += 499;
    expect(breaker.canExecute()).toBe(false);
    now += 1;
    expect(breaker.state).toBe("half-open");
    expect(breaker.canExecute()).toBe(true);

    breaker.recordFailure();
    expect(breaker.state).toBe("open");
    expect(breaker.canExecute()).toBe(false);

    now += 500;
    expect(breaker.state).toBe("half-open");
    breaker.recordSuccess();
    expect(breaker.state).toBe("closed");
    expect(breaker.failureCount).toBe(0);
    expect(breaker.canExecute()).toBe(true);
  });
});

describe("createProviderFromEnv", () => {
  it("無 AI_API_KEY 回 null", () => {
    expect(createProviderFromEnv({})).toBeNull();
    expect(createProviderFromEnv({ AI_API_KEY: "   " })).toBeNull();
  });

  it("有 AI_API_KEY 回 provider 並套用 env 設定", async () => {
    const fetchFn = vi.fn(async () => okResponse("from-env"));
    const provider = createProviderFromEnv(
      {
        AI_API_KEY: API_KEY,
        AI_BASE_URL: "https://env.example.com/v1",
        AI_MODEL: "env-model",
        AI_TIMEOUT_MS: "5000",
        AI_MAX_CONCURRENCY: 2,
      },
      { fetchFn: fetchFn as unknown as typeof fetch, sleepFn: noSleep },
    );
    expect(provider).not.toBeNull();
    await expect(provider?.chat({ system: "s", user: "u" })).resolves.toBe("from-env");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://env.example.com/v1/chat/completions");
    expect(JSON.parse(init.body as string).model).toBe("env-model");
    // 非 DeepSeek 官方主機不送 thinking 專屬參數
    expect(JSON.parse(init.body as string)).not.toHaveProperty("thinking");
  });

  it("未設 AI_BASE_URL/AI_MODEL 時用 DeepSeek 現行預設並關閉 thinking", async () => {
    const fetchFn = vi.fn(async () => okResponse("deepseek-default"));
    const provider = createProviderFromEnv(
      { AI_API_KEY: API_KEY },
      { fetchFn: fetchFn as unknown as typeof fetch, sleepFn: noSleep },
    );
    expect(provider).not.toBeNull();
    await expect(provider?.chat({ system: "s", user: "u" })).resolves.toBe("deepseek-default");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("deepseek-flash");
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.response_format).toEqual({ type: "json_object" });
  });
});
