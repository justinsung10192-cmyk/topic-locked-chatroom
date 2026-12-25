
import { describe, it, expect } from "vitest";
import { parseEnv, createRoomInput, meterChannel, REDIS_KEYS, authCookieOptions, mailConfigured, emailLoginEnabled } from "../src/index.js";

const base = { SESSION_SECRET: "x".repeat(32), IP_HMAC_SECRET: "y".repeat(32) };
describe("env", () => {
  it("development 可啟動", () => { expect(parseEnv({ ...base }).NODE_ENV).toBe("development"); });
  it("production 缺密鑰 fail-fast", () => {
    expect(() => parseEnv({ ...base, NODE_ENV: "production" })).toThrow(/Production env/);
  });
  it("production 禁止 dev mocks", () => {
    expect(() => parseEnv({ ...base, NODE_ENV: "production", ALLOW_DEV_MOCKS: "true",
      DATABASE_URL: "postgres://a", REDIS_URL: "redis://a", AI_API_KEY: "k",
      GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b", TURNSTILE_SECRET_KEY: "c", SMTP_URL: "smtp://a" })).toThrow();
  });
});
describe("cookie SameSite", () => {
  it("預設 lax，development 不強制 Secure", () => {
    const env = parseEnv({ ...base });
    expect(env.COOKIE_SAME_SITE).toBe("lax");
    expect(authCookieOptions(env)).toEqual({ httpOnly: true, secure: false, sameSite: "lax", path: "/" });
  });
  it("none 時強制 Secure（跨站部署）", () => {
    const env = parseEnv({ ...base, COOKIE_SAME_SITE: "none" });
    expect(authCookieOptions(env)).toEqual({ httpOnly: true, secure: true, sameSite: "none", path: "/" });
  });
  it("production 一律 Secure；非法值拒絕", () => {
    const env = parseEnv({ ...base, NODE_ENV: "production", DATABASE_URL: "postgres://a",
      REDIS_URL: "redis://a", AI_API_KEY: "k", GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b",
      TURNSTILE_SECRET_KEY: "c", SMTP_URL: "https://a" });
    expect(authCookieOptions(env).secure).toBe(true);
    expect(() => parseEnv({ ...base, COOKIE_SAME_SITE: "sometimes" })).toThrow();
  });
});
describe("schemas", () => {
  it("建房僅主題/說明/公開私人/密碼，多餘欄位拒絕", () => {
    expect(createRoomInput.parse({ topic: "棒球", description: "", visibility: "public" }).topic).toBe("棒球");
    expect(() => createRoomInput.parse({ topic: "棒球", visibility: "public", keywords: ["x"] })).toThrow();
    expect(() => createRoomInput.parse({ topic: "棒球", visibility: "public", strictness: 9 })).toThrow();
  });
  it("私有儀表頻道格式", () => { expect(meterChannel("u1", "r1")).toBe("user:u1:meter:r1"); });
  it("redis key 消毒", () => { expect(REDIS_KEYS.roomMessages("a:*")).not.toContain("*"); });
});

describe("mail env", () => {
  const prod = { ...base, NODE_ENV: "production", DATABASE_URL: "postgres://a",
    REDIS_URL: "redis://a", AI_API_KEY: "k", GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b",
    TURNSTILE_SECRET_KEY: "c" };
  it("production 無寄信設定可啟動（僅 Google 登入）", () => {
    const env = parseEnv({ ...prod });
    expect(mailConfigured(env)).toBe(false);
    expect(emailLoginEnabled(env)).toBe(false);
    // 預設值不算半套：MAIL_PROVIDER=webhook / MAIL_FROM 預設值可留著
    expect(() => parseEnv({ ...prod, MAIL_PROVIDER: "webhook", MAIL_FROM: "no-reply@example.com" })).not.toThrow();
    // 空字串視為未設定
    expect(() => parseEnv({ ...prod, MAIL_API_KEY: "", SMTP_URL: "", MAIL_FROM: "" })).not.toThrow();
  });
  it("production 半套寄信設定 fail-fast", () => {
    expect(() => parseEnv({ ...prod, MAIL_PROVIDER: "brevo" })).toThrow(/mail config incomplete/);
    expect(() => parseEnv({ ...prod, MAIL_PROVIDER: "webhook", MAIL_API_KEY: "k" })).toThrow(/mail config incomplete/);
    expect(() => parseEnv({ ...prod, MAIL_API_KEY: "k" })).toThrow(/mail config incomplete/);
    expect(() => parseEnv({ ...prod, MAIL_FROM: "noreply@chat.example.com" })).toThrow(/mail config incomplete/);
    expect(() => parseEnv({ ...prod, SMTP_URL: "smtp://mail.example.com" })).toThrow(/mail config incomplete/);
    expect(() => parseEnv({ ...prod, MAIL_PROVIDER: "resend", MAIL_API_KEY: "k", MAIL_FROM: "" })).toThrow(/mail config incomplete/);
  });
  it("production 有 MAIL_PROVIDER+MAIL_API_KEY 通過（免 SMTP_URL）", () => {
    expect(parseEnv({ ...prod, MAIL_PROVIDER: "brevo", MAIL_API_KEY: "k" }).MAIL_PROVIDER).toBe("brevo");
    expect(parseEnv({ ...prod, MAIL_PROVIDER: "resend", MAIL_API_KEY: "k" }).MAIL_PROVIDER).toBe("resend");
    const env = parseEnv({ ...prod, MAIL_PROVIDER: "brevo", MAIL_API_KEY: "k", MAIL_FROM: "noreply@chat.example.com" });
    expect(mailConfigured(env)).toBe(true);
    expect(emailLoginEnabled(env)).toBe(true);
    expect(mailConfigured(parseEnv({ ...prod, SMTP_URL: "https://hooks.example.com/mail" }))).toBe(true);
  });
  it("預設 webhook；非法 provider 拒絕", () => {
    expect(parseEnv({ ...base }).MAIL_PROVIDER).toBe("webhook");
    expect(() => parseEnv({ ...base, MAIL_PROVIDER: "sendgrid" })).toThrow();
  });
});
