import { describe, it, expect, vi } from "vitest";
import { createHash, createHmac } from "node:crypto";
import {
  hashIp,
  hashFingerprint,
  extractClientIp,
  createRateLimiter,
  RATE_LIMIT_LUA,
  hashPassword,
  verifyPassword,
  generateInviteCode,
  hashInviteCode,
  verifyTurnstile,
  createTurnstileVerifier,
  isOriginAllowed,
  securityHeaders,
  createLogger,
  redact,
} from "../src/index.js";

describe("hashIp / hashFingerprint", () => {
  it("HMAC-SHA256 hex，不含原文，確定性", () => {
    const h = hashIp("203.0.113.7", "test-secret-0123456789abcdef");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain("203.0.113.7");
    expect(h).toBe(hashIp("203.0.113.7", "test-secret-0123456789abcdef"));
    expect(h).toBe(
      createHmac("sha256", "test-secret-0123456789abcdef").update("203.0.113.7").digest("hex"),
    );
    expect(hashIp("203.0.113.7", "other-secret")).not.toBe(h);
    expect(hashFingerprint("fp-abc", "s")).toMatch(/^[0-9a-f]{64}$/);
    expect(() => hashIp("1.2.3.4", "")).toThrow();
  });
});

describe("extractClientIp", () => {
  it("非受信任來源偽造 XFF 被忽略", () => {
    expect(
      extractClientIp({ "x-forwarded-for": "1.1.1.1" }, "203.0.113.9", ["10.0.0.1"]),
    ).toBe("203.0.113.9");
    expect(extractClientIp({ "x-forwarded-for": "1.1.1.1" }, "203.0.113.9", [])).toBe(
      "203.0.113.9",
    );
  });

  it("受信任代理時取 XFF 第一個非受信任位址（由右往左）", () => {
    expect(
      extractClientIp(
        { "X-Forwarded-For": "198.51.100.3, 10.0.0.2" },
        "10.0.0.1",
        ["10.0.0.0/8"],
      ),
    ).toBe("198.51.100.3");
    // 左側偽造 prepend 不採信：真實客戶端是右側第一個非受信任
    expect(
      extractClientIp(
        { "x-forwarded-for": "6.6.6.6, 198.51.100.3, 10.0.0.2" },
        "10.0.0.1",
        ["10.0.0.0/8"],
      ),
    ).toBe("198.51.100.3");
  });

  it("CIDR 與精確比對、無 XFF 回 remote", () => {
    expect(extractClientIp({}, "10.1.2.3", ["10.0.0.0/8"])).toBe("10.1.2.3");
    expect(
      extractClientIp({ "x-forwarded-for": "198.51.100.3" }, "172.16.0.1", ["172.16.0.1"]),
    ).toBe("198.51.100.3");
    expect(
      extractClientIp({ "x-forwarded-for": "not-an-ip" }, "10.0.0.1", ["10.0.0.0/8"]),
    ).toBe("10.0.0.1");
  });
});

describe("createRateLimiter in-memory", () => {
  it("滑動視窗：額度內允許、超額拒絕、視窗滑過後恢復", async () => {
    let now = 1_000_000;
    const limiter = createRateLimiter(null, { now: () => now });
    expect((await limiter.check("k", 2, 60)).allowed).toBe(true);
    const second = await limiter.check("k", 2, 60);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(0);
    const third = await limiter.check("k", 2, 60);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSec).toBeGreaterThan(0);
    expect(third.retryAfterSec).toBeLessThanOrEqual(60);
    // 不同 key 不互相影響
    expect((await limiter.check("other", 2, 60)).allowed).toBe(true);
    now += 61_000;
    expect((await limiter.check("k", 2, 60)).allowed).toBe(true);
  });

  it("redis 路徑使用 Lua 並解析回傳", async () => {
    const evalFn = vi.fn(async () => [1, 4, 0]);
    const limiter = createRateLimiter({ eval: evalFn });
    const res = await limiter.check("tlc:rl:test", 5, 60);
    expect(res).toEqual({ allowed: true, remaining: 4, retryAfterSec: 0 });
    expect(evalFn).toHaveBeenCalledWith(
      RATE_LIMIT_LUA,
      1,
      "tlc:rl:test",
      expect.any(Number),
      60000,
      5,
      expect.any(String),
    );
    expect(RATE_LIMIT_LUA).toContain("ZADD");
  });
});

describe("Argon2id 密碼", () => {
  it("hash/verify 往返，錯誤密碼不通過", async () => {
    const hash = await hashPassword("correct horse battery staple");
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(hash, "correct horse battery staple")).toBe(true);
    expect(await verifyPassword(hash, "wrong password")).toBe(false);
    expect(await verifyPassword("not-a-hash", "x")).toBe(false);
  });
});

describe("邀請碼", () => {
  it("base64url 24 字元，雜湊為 SHA-256 hex 且可重算", () => {
    const { code, codeHash } = generateInviteCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(codeHash).toBe(createHash("sha256").update(code).digest("hex"));
    expect(hashInviteCode(code)).toBe(codeHash);
    expect(generateInviteCode().code).not.toBe(code);
  });
});

describe("Turnstile", () => {
  it("verifyTurnstile 成功/失敗/例外皆正確處理", async () => {
    const okFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true }),
    })) as unknown as typeof fetch;
    expect(await verifyTurnstile("tok", "secret", "203.0.113.1", okFetch)).toBe(true);
    const [url, init] = (okFetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(String((init as RequestInit).body)).toContain("response=tok");

    const failFetch = (async () => ({
      ok: true,
      json: async () => ({ success: false }),
    })) as unknown as typeof fetch;
    expect(await verifyTurnstile("tok", "secret", undefined, failFetch)).toBe(false);

    const throwFetch = (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    expect(await verifyTurnstile("tok", "secret", undefined, throwFetch)).toBe(false);
    expect(await verifyTurnstile("", "secret", undefined, okFetch)).toBe(false);
  });

  it("dev+mock 無 secret 永遠通過；production 無 secret 拋錯", async () => {
    const mock = createTurnstileVerifier({ NODE_ENV: "development", ALLOW_DEV_MOCKS: true });
    expect(await mock("anything")).toBe(true);
    expect(() => createTurnstileVerifier({ NODE_ENV: "production" })).toThrow(
      /TURNSTILE_SECRET_KEY/,
    );
    expect(() =>
      createTurnstileVerifier({ NODE_ENV: "production", ALLOW_DEV_MOCKS: true }),
    ).toThrow();
    expect(() => createTurnstileVerifier({ NODE_ENV: "development" })).toThrow();
  });

  it("有 secret 走真驗證", async () => {
    const fetchFn = (async () => ({
      ok: true,
      json: async () => ({ success: true }),
    })) as unknown as typeof fetch;
    const verifier = createTurnstileVerifier(
      { NODE_ENV: "production", TURNSTILE_SECRET_KEY: "sec" },
      fetchFn,
    );
    expect(await verifier("tok", "203.0.113.1")).toBe(true);
  });
});

describe("origin 與安全標頭", () => {
  it("isOriginAllowed 精確比對", () => {
    expect(isOriginAllowed("https://app.example.com", ["https://app.example.com"])).toBe(true);
    expect(isOriginAllowed("https://app.example.com/", ["https://app.example.com"])).toBe(true);
    expect(isOriginAllowed("https://evil.example.com", ["https://app.example.com"])).toBe(false);
    expect(isOriginAllowed(null, ["https://app.example.com"])).toBe(false);
    expect(isOriginAllowed("not a url", ["https://app.example.com"])).toBe(false);
  });

  it("securityHeaders 含 CSP/HSTS/nosniff/frame-ancestors/Referrer-Policy", () => {
    const h = securityHeaders();
    expect(h["Content-Security-Policy"]).toContain("connect-src 'self' wss: https:");
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(h["Strict-Transport-Security"]).toContain("max-age=");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Referrer-Policy"]).toBe("no-referrer");
  });
});

describe("logger 脫敏", () => {
  it("redact 遞迴遮罩敏感鍵，保留一般欄位", () => {
    const out = redact({
      userId: "u1",
      ip: "203.0.113.7",
      clientIp: "203.0.113.8",
      password: "hunter2",
      nested: { token: "abc", apiKey: "k", authorization: "Bearer x", count: 3 },
      text: "聊天原文不該出現",
      message: "也不該",
      cookie: "session=1",
      secret: "s",
      content: "c",
      description: "一般說明保留",
    }) as Record<string, unknown>;
    expect(out.userId).toBe("u1");
    expect(out.ip).toBe("[REDACTED]");
    expect(out.clientIp).toBe("[REDACTED]");
    expect(out.password).toBe("[REDACTED]");
    expect((out.nested as Record<string, unknown>).token).toBe("[REDACTED]");
    expect((out.nested as Record<string, unknown>).apiKey).toBe("[REDACTED]");
    expect((out.nested as Record<string, unknown>).count).toBe(3);
    expect(out.text).toBe("[REDACTED]");
    expect(out.message).toBe("[REDACTED]");
    expect(out.cookie).toBe("[REDACTED]");
    expect(out.description).toBe("一般說明保留");
    expect(JSON.stringify(out)).not.toContain("203.0.113");
    expect(JSON.stringify(out)).not.toContain("聊天原文");
  });

  it("createLogger 輸出 JSON 行且脫敏", () => {
    const lines: string[] = [];
    const logger = createLogger("test", { sink: (line) => lines.push(line) });
    logger.info("room_joined", { roomId: "r1", ip: "203.0.113.7", text: "原文" });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(parsed.logger).toBe("test");
    expect(parsed.event).toBe("room_joined");
    expect(lines[0]).not.toContain("203.0.113.7");
    expect(lines[0]).not.toContain("原文");
  });

  it("redact 處理循環參照", () => {
    const a: Record<string, unknown> = { name: "a" };
    a.self = a;
    expect(() => JSON.stringify(redact(a))).not.toThrow();
  });
});
