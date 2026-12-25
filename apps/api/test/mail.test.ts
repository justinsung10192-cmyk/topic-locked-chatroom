import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "@tlc/shared";
import { sendMagicLink } from "../src/auth.js";
import type { AppContext } from "../src/context.js";

const SECRET = "test-secret-at-least-32-characters-long";
const LINK = "https://api.example.com/api/auth/email/verify?token=tok123";

function ctxWith(extra: Record<string, string>): AppContext {
  const env = parseEnv({
    SESSION_SECRET: SECRET, IP_HMAC_SECRET: SECRET,
    MAIL_FROM: "no-reply@example.com", ...extra,
  });
  return { env } as AppContext;
}

function mockFetch(status = 200) {
  const fn = vi.fn(async () => new Response("{}", { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("mail adapter", () => {
  it("brevo：官方 API 路徑、api-key header 與 body 形狀", async () => {
    const fetchFn = mockFetch();
    await sendMagicLink(ctxWith({ MAIL_PROVIDER: "brevo", MAIL_API_KEY: "brevo-key" }), "a@example.com", LINK);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.brevo.com/v3/smtp/email");
    expect((init.headers as Record<string, string>)["api-key"]).toBe("brevo-key");
    expect(JSON.parse(init.body as string)).toEqual({
      sender: { email: "no-reply@example.com" },
      to: [{ email: "a@example.com" }],
      subject: "你的登入連結",
      textContent: expect.stringContaining(LINK),
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("resend：官方 API 路徑、Bearer header 與 body 形狀", async () => {
    const fetchFn = mockFetch();
    await sendMagicLink(ctxWith({ MAIL_PROVIDER: "resend", MAIL_API_KEY: "resend-key" }), "a@example.com", LINK);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer resend-key");
    expect(JSON.parse(init.body as string)).toEqual({
      from: "no-reply@example.com",
      to: ["a@example.com"],
      subject: "你的登入連結",
      text: expect.stringContaining(LINK),
    });
  });

  it("webhook（預設）：SMTP_URL https POST JSON，相容舊設定", async () => {
    const fetchFn = mockFetch();
    await sendMagicLink(ctxWith({ SMTP_URL: "https://hooks.example.com/mail" }), "a@example.com", LINK);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hooks.example.com/mail");
    expect(JSON.parse(init.body as string)).toEqual({
      to: "a@example.com", from: "no-reply@example.com",
      subject: "你的登入連結", text: expect.stringContaining(LINK),
    });
  });

  it("非 2xx 拋錯，錯誤訊息不含金鑰與完整連結", async () => {
    mockFetch(401);
    const err = await sendMagicLink(
      ctxWith({ MAIL_PROVIDER: "brevo", MAIL_API_KEY: "super-secret-key" }), "a@example.com", LINK,
    ).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("401");
    expect((err as Error).message).not.toContain("super-secret-key");
    expect((err as Error).message).not.toContain(LINK);
  });

  it("未設定寄信（development）不呼叫 fetch、不拋錯", async () => {
    const fetchFn = mockFetch();
    await expect(sendMagicLink(ctxWith({}), "a@example.com", LINK)).resolves.toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
