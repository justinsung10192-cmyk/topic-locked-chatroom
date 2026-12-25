/**
 * Auth：Email Magic Link + Google OAuth Adapter + HMAC 簽章 session cookie。
 * - magic token 只存 SHA-256 雜湊、15 分鐘、單次使用。
 * - session cookie：HttpOnly / Path=/，SameSite 由 COOKIE_SAME_SITE 決定（預設 Lax；
 *   跨站部署設 none 並強制 Secure，見 @tlc/shared authCookieOptions），payload 僅 uid+exp。
 * - dev mock（development + ALLOW_DEV_MOCKS）：email request 回 devLink、Google 直接建使用者登入。
 * - 寄信選配：未設定寄信（且非 dev mock）時 Email 登入停用，端點回 503 email_login_disabled，
 *   不建 token、不寄信；Google OAuth 不受影響。前端以 GET /api/auth/methods 查詢。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { authCookieOptions, devMocksAllowed, emailAuthInput, emailLoginEnabled, ERROR_CODES, type Env } from "@tlc/shared";
import { createLogger } from "@tlc/security";
import type { AppContext } from "./context.js";
import { apiError } from "./context.js";
import type { UserRecord } from "./db.js";

const log = createLogger("api:auth");
export const SESSION_COOKIE = "tlc_session";
const SESSION_TTL_SEC = 7 * 24 * 3600;
const MAGIC_TTL_MS = 15 * 60 * 1000;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

export function createSessionValue(userId: string, env: Env, now: number): string {
  const payload = b64url(JSON.stringify({ uid: userId, exp: Math.floor(now / 1000) + SESSION_TTL_SEC }));
  const sig = createHmac("sha256", env.SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionValue(value: string | undefined, env: Env, now: number): string | null {
  if (!value) return null;
  const [payload, sig] = value.split(".");
  if (!payload || !sig) return null;
  const expected = createHmac("sha256", env.SESSION_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { uid?: string; exp?: number };
    if (!data.uid || !data.exp || data.exp < Math.floor(now / 1000)) return null;
    return data.uid;
  } catch { return null; }
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setSessionCookie(reply: FastifyReply, userId: string, ctx: AppContext) {
  reply.setCookie(SESSION_COOKIE, createSessionValue(userId, ctx.env, ctx.now()), {
    ...authCookieOptions(ctx.env),
    maxAge: SESSION_TTL_SEC,
  });
}

const publicUser = (u: UserRecord) => ({ id: u.id, email: u.email, displayName: u.displayName });

/**
 * 寄信 Adapter（走 https API，不加 nodemailer 依賴；雲端免費層常封 outbound SMTP 埠）：
 * - MAIL_PROVIDER=brevo：POST api.brevo.com/v3/smtp/email，header api-key。
 * - MAIL_PROVIDER=resend：POST api.resend.com/emails，header Authorization: Bearer。
 * - MAIL_PROVIDER=webhook（預設，相容舊設定）：SMTP_URL 為 https:// 時 POST JSON {to, from, subject, text}。
 * - 未設定寄信（development）：只寫脫敏摘要 log，不寄出。
 * 永不 log 金鑰/token/完整連結；錯誤訊息只含 provider 與 HTTP 狀態。
 */
export async function sendMagicLink(ctx: AppContext, email: string, link: string): Promise<void> {
  const { SMTP_URL, MAIL_PROVIDER, MAIL_API_KEY, MAIL_FROM } = ctx.env;
  const subject = "你的登入連結";
  const text = `點此登入（15 分鐘內有效）：${link}`;
  const post = async (url: string, headers: Record<string, string>, body: unknown) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`mail provider ${MAIL_PROVIDER} failed: ${res.status}`);
  };
  if (MAIL_PROVIDER === "brevo" && MAIL_API_KEY) {
    await post("https://api.brevo.com/v3/smtp/email",
      { "api-key": MAIL_API_KEY },
      { sender: { email: MAIL_FROM }, to: [{ email }], subject, textContent: text });
    return;
  }
  if (MAIL_PROVIDER === "resend" && MAIL_API_KEY) {
    await post("https://api.resend.com/emails",
      { authorization: `Bearer ${MAIL_API_KEY}` },
      { from: MAIL_FROM, to: [email], subject, text });
    return;
  }
  if (SMTP_URL && SMTP_URL.startsWith("https://")) {
    await post(SMTP_URL, {}, { to: email, from: MAIL_FROM, subject, text });
    return;
  }
  const masked = email.replace(/^(.).*(@.*)$/, "$1***$2");
  log.info("magic link issued (mail adapter: console summary only)", { to: masked });
}

async function findOrCreateByEmail(ctx: AppContext, email: string, displayName?: string): Promise<UserRecord> {
  const existing = await ctx.db.users.findByEmail(email);
  if (existing) return existing;
  return ctx.db.users.create({
    email,
    displayName: (displayName || email.split("@")[0]).slice(0, 30),
  });
}

export function registerAuthRoutes(fastify: FastifyInstance, ctx: AppContext) {
  const { env } = ctx;

  // 登入方式狀態（僅布林，不洩漏寄信設定細節）
  fastify.get("/api/auth/methods", async () => ({ emailLoginEnabled: emailLoginEnabled(env) }));

  fastify.post("/api/auth/email/request", async (req, reply) => {
    if (!emailLoginEnabled(env)) {
      return reply.code(503).send(apiError(ERROR_CODES.EMAIL_LOGIN_DISABLED, "email login is disabled"));
    }
    const parsed = emailAuthInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(apiError(ERROR_CODES.VALIDATION, "invalid email"));
    const { email, turnstileToken } = parsed.data;
    const ipHash = ctx.ipHashOf(req);
    const [byIp, byEmail] = await Promise.all([
      ctx.store.rateLimit(`auth-email-ip:${ipHash}`, 10, 3600),
      ctx.store.rateLimit(`auth-email-addr:${sha256(email.toLowerCase())}`, 5, 3600),
    ]);
    if (!byIp.allowed || !byEmail.allowed) {
      return reply.code(429).send(apiError(ERROR_CODES.RATE_LIMITED, "too many requests",
        { retryAfterSec: Math.max(byIp.retryAfterSec, byEmail.retryAfterSec) }));
    }
    if (!(await ctx.verifyTurnstile(turnstileToken, ctx.clientIp(req)))) {
      return reply.code(403).send(apiError(ERROR_CODES.TURNSTILE_FAILED, "turnstile verification failed"));
    }
    const token = randomBytes(32).toString("base64url");
    await ctx.db.magicTokens.create({ email, tokenHash: sha256(token), expiresAt: ctx.now() + MAGIC_TTL_MS });
    // 連結指向 api verify（GET 成功後 redirect 回 WEB_ORIGIN）；host 由請求推導
    const proto = env.NODE_ENV === "production" ? "https" : "http";
    const host = req.headers.host ?? "localhost:4000";
    const link = `${proto}://${host}/api/auth/email/verify?token=${encodeURIComponent(token)}`;
    try { await sendMagicLink(ctx, email, link); }
    catch (e) { log.error("send magic link failed", { err: String(e) }); }
    // 不洩漏帳號是否存在；dev mock 才回 devLink 供本機測試
    const body: Record<string, unknown> = { ok: true };
    if (devMocksAllowed(env)) body.devLink = link;
    return reply.send(body);
  });

  const verifyHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!emailLoginEnabled(env)) {
      return reply.code(503).send(apiError(ERROR_CODES.EMAIL_LOGIN_DISABLED, "email login is disabled"));
    }
    const source = (req.method === "GET" ? req.query : req.body) as Record<string, unknown> | undefined;
    const parsed = z.object({ token: z.string().min(10).max(512) }).safeParse(source ?? {});
    if (!parsed.success) return reply.code(400).send(apiError(ERROR_CODES.VALIDATION, "missing token"));
    const consumed = await ctx.db.magicTokens.consume(sha256(parsed.data.token), ctx.now());
    if (!consumed) return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "invalid or expired link"));
    const user = await findOrCreateByEmail(ctx, consumed.email);
    setSessionCookie(reply, user.id, ctx);
    await ctx.db.audit.insert({ type: "auth.email_login", actorId: user.id, roomId: null, summary: "email magic link login", at: ctx.now() });
    if (req.method === "GET" && (req.headers.accept ?? "").includes("text/html")) {
      return reply.redirect(env.WEB_ORIGIN);
    }
    return reply.send({ ok: true, user: publicUser(user) });
  };
  fastify.get("/api/auth/email/verify", verifyHandler);
  fastify.post("/api/auth/email/verify", verifyHandler);

  fastify.get("/api/auth/google", async (req, reply) => {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      if (devMocksAllowed(env)) {
        const user = await findOrCreateByEmail(ctx, "dev-google@example.com", "Dev Google User");
        setSessionCookie(reply, user.id, ctx);
        return reply.redirect(env.WEB_ORIGIN);
      }
      return reply.code(503).send(apiError(ERROR_CODES.FORBIDDEN, "google oauth not configured"));
    }
    const state = randomBytes(16).toString("base64url");
    reply.setCookie("tlc_oauth_state", state, { ...authCookieOptions(env), maxAge: 600 });
    const redirectUri = env.GOOGLE_REDIRECT_URI ?? `${env.WEB_ORIGIN}/api/auth/google/callback`;
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    return reply.redirect(url.toString());
  });

  fastify.get("/api/auth/google/callback", async (req, reply) => {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return reply.code(503).send(apiError(ERROR_CODES.FORBIDDEN, "google oauth not configured"));
    }
    const q = req.query as { code?: string; state?: string };
    const cookies = parseCookieHeader(req.headers.cookie);
    if (!q.code || !q.state || cookies.tlc_oauth_state !== q.state) {
      return reply.code(400).send(apiError(ERROR_CODES.VALIDATION, "invalid oauth state"));
    }
    const redirectUri = env.GOOGLE_REDIRECT_URI ?? `${env.WEB_ORIGIN}/api/auth/google/callback`;
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: q.code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri, grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "google token exchange failed"));
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "google token missing"));
    const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (!infoRes.ok) return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "google userinfo failed"));
    const info = (await infoRes.json()) as { sub?: string; email?: string; name?: string; email_verified?: boolean };
    if (!info.sub || !info.email || info.email_verified === false) {
      return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "google account not verified"));
    }
    let user = await ctx.db.users.findByGoogleId(info.sub);
    if (!user) {
      const byEmail = await ctx.db.users.findByEmail(info.email);
      user = byEmail ?? (await ctx.db.users.create({
        email: info.email, googleId: info.sub,
        displayName: (info.name || info.email.split("@")[0]).slice(0, 30),
      }));
    }
    reply.clearCookie("tlc_oauth_state", authCookieOptions(env));
    setSessionCookie(reply, user.id, ctx);
    await ctx.db.audit.insert({ type: "auth.google_login", actorId: user.id, roomId: null, summary: "google oauth login", at: ctx.now() });
    return reply.redirect(env.WEB_ORIGIN);
  });

  fastify.post("/api/auth/logout", async (req, reply) => {
    // Origin 驗證由全域 hook 處理（CSRF）
    reply.clearCookie(SESSION_COOKIE, authCookieOptions(env));
    return reply.send({ ok: true });
  });

  fastify.get("/api/me", async (req, reply) => {
    const user = await ctx.sessionUser(req);
    if (!user) return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "not logged in"));
    return reply.send({ user: publicUser(user) });
  });
}
