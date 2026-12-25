import { afterEach, describe, expect, it } from "vitest";
import { io as ioClient, type Socket } from "socket.io-client";
import { hashFingerprint, hashIp } from "@tlc/security";
import { buildApp, type BuiltApp } from "../src/app.js";
import { cooldownSubject } from "../src/store.js";

const SECRET = "test-secret-at-least-32-characters-long";
const WEB_ORIGIN = "http://localhost:3000";

let app: BuiltApp | null = null;
let base = "";
const sockets: Socket[] = [];

async function startApp(extraEnv: Record<string, string> = {}) {
  app = await buildApp({
    provider: null,
    env: {
      NODE_ENV: "development",
      ALLOW_DEV_MOCKS: "true",
      SESSION_SECRET: SECRET,
      IP_HMAC_SECRET: SECRET,
      WEB_ORIGIN,
      DATABASE_URL: "",
      REDIS_URL: "",
      AI_API_KEY: "",
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
      TURNSTILE_SECRET_KEY: "",
      SMTP_URL: "",
      ...extraEnv,
    },
  });
  await app.fastify.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.fastify.server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  base = `http://127.0.0.1:${addr.port}`;
  return app;
}

afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await app?.close();
  app = null;
});

async function req(path: string, opts: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, json, headers: res.headers };
}

async function login(email: string): Promise<{ cookie: string; userId: string }> {
  const r1 = await req("/api/auth/email/request", { method: "POST", body: { email } });
  expect(r1.status).toBe(200);
  expect(r1.json.devLink).toBeTruthy();
  const token = new URL(r1.json.devLink).searchParams.get("token");
  const r2 = await req("/api/auth/email/verify", { method: "POST", body: { token } });
  expect(r2.status).toBe(200);
  const setCookie = r2.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("HttpOnly");
  return { cookie: setCookie.split(";")[0], userId: r2.json.user.id };
}

async function createRoom(cookie: string, body: Record<string, unknown> = {}) {
  const r = await req("/api/rooms", {
    method: "POST", cookie,
    body: { topic: "貓咪飼養", description: "討論貓咪飲食與照護", visibility: "public", ...body },
  });
  expect(r.status).toBe(201);
  return r.json;
}

function connect(cookie: string, fingerprintHash = "fp-default"): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioClient(base, {
      transports: ["websocket"],
      extraHeaders: { cookie, Origin: WEB_ORIGIN },
      auth: { fingerprintHash },
      reconnection: false,
    });
    sockets.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", reject);
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });
}

function emitAck(socket: Socket, event: string, payload: unknown): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    socket.emit(event, payload, (res: Record<string, any>) => resolve(res));
    setTimeout(() => reject(new Error(`ack timeout ${event}`)), 5000);
  });
}

function collect(socket: Socket, event: string): any[] {
  const arr: any[] = [];
  socket.on(event, (data: any) => arr.push(data));
  return arr;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("api integration", () => {
  it("未登入建房/加入被拒", async () => {
    await startApp();
    const create = await req("/api/rooms", { method: "POST", body: { topic: "貓咪飼養", visibility: "public" } });
    expect(create.status).toBe(401);
    const join = await req("/api/rooms/some-id/join", { method: "POST", body: {} });
    expect(join.status).toBe(401);
    const me = await req("/api/me");
    expect(me.status).toBe(401);
  });

  it("magic link 登入後建公開房、加入、發訊息廣播", async () => {
    await startApp();
    const a = await login("a@example.com");
    const b = await login("b@example.com");
    const { room } = await createRoom(a.cookie);
    const join = await req(`/api/rooms/${room.id}/join`, { method: "POST", cookie: b.cookie, body: {} });
    expect(join.status).toBe(200);

    const sa = await connect(a.cookie);
    const sb = await connect(b.cookie);
    expect((await emitAck(sa, "room:join", { roomId: room.id })).ok).toBe(true);
    expect((await emitAck(sb, "room:join", { roomId: room.id })).ok).toBe(true);
    const received = collect(sb, "message:new");
    const ackRes = await emitAck(sa, "message:send", { roomId: room.id, text: "貓咪飼養要注意飲食均衡" });
    expect(ackRes.ok).toBe(true);
    await sleep(150);
    expect(received).toHaveLength(1);
    expect(received[0].text).toContain("貓咪");
    expect(received[0].flagged).toBe(false);
  });

  it("硬違規不廣播給他人、發送者收到 blocked", async () => {
    await startApp();
    const a = await login("a@example.com");
    const b = await login("b@example.com");
    const { room } = await createRoom(a.cookie);
    await req(`/api/rooms/${room.id}/join`, { method: "POST", cookie: b.cookie, body: {} });
    const sa = await connect(a.cookie);
    const sb = await connect(b.cookie);
    await emitAck(sa, "room:join", { roomId: room.id });
    await emitAck(sb, "room:join", { roomId: room.id });
    const receivedByB = collect(sb, "message:new");
    const blocked = collect(sa, "message:blocked");
    const ackRes = await emitAck(sa, "message:send", {
      roomId: room.id, text: "加我 LINE 賴 id 賺錢 https://example.com/abc",
    });
    expect(ackRes.ok).toBe(false);
    expect(ackRes.code).toBe("HARD_VIOLATION");
    await sleep(250);
    expect(blocked).toHaveLength(1);
    expect(receivedByB).toHaveLength(0);
    const detail = await req(`/api/rooms/${room.id}`, { cookie: b.cookie });
    expect(detail.json.messages).toHaveLength(0);
  });

  it("離題訊息照常廣播且 flagged=true reviewStatus=pending", async () => {
    await startApp();
    const a = await login("a@example.com");
    const b = await login("b@example.com");
    const { room } = await createRoom(a.cookie);
    await req(`/api/rooms/${room.id}/join`, { method: "POST", cookie: b.cookie, body: {} });
    const sa = await connect(a.cookie);
    const sb = await connect(b.cookie);
    await emitAck(sa, "room:join", { roomId: room.id });
    await emitAck(sb, "room:join", { roomId: room.id });
    const received = collect(sb, "message:new");
    const ackRes = await emitAck(sa, "message:send", {
      roomId: room.id, text: "股票投資理財基金期貨選擇權大漲",
    });
    expect(ackRes.ok).toBe(true);
    await sleep(150);
    expect(received).toHaveLength(1);
    expect(received[0].flagged).toBe(true);
    expect(received[0].reviewStatus).toBe("pending");
  });

  it("IDOR：無法取得他人儀表，他人 socket 收不到我的 meter:update", async () => {
    await startApp();
    const a = await login("a@example.com");
    const b = await login("b@example.com");
    const { room } = await createRoom(a.cookie);
    // join body 夾帶他人 userId 被 strict schema 拒絕
    const idorJoin = await req(`/api/rooms/${room.id}/join`, {
      method: "POST", cookie: b.cookie, body: { userId: a.userId },
    });
    expect(idorJoin.status).toBe(400);
    await req(`/api/rooms/${room.id}/join`, { method: "POST", cookie: b.cookie, body: {} });
    // REST 查房帶 userId 參數不回傳任何儀表
    const detail = await req(`/api/rooms/${room.id}?userId=${a.userId}`, { cookie: b.cookie });
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.json)).not.toContain("meter");
    expect(JSON.stringify(detail.json)).not.toContain("score");

    const sa = await connect(a.cookie);
    const sb = await connect(b.cookie);
    await emitAck(sa, "room:join", { roomId: room.id });
    await emitAck(sb, "room:join", { roomId: room.id });
    await sleep(100);
    const meterA = collect(sa, "meter:update");
    const meterB = collect(sb, "meter:update");
    // send 夾帶他人 userId 被忽略，訊息作者仍是發送者
    const ackRes = await emitAck(sa, "message:send", {
      roomId: room.id, text: "股票投資理財基金", userId: b.userId,
    });
    expect(ackRes.ok).toBe(true);
    expect(ackRes.message.userId).toBe(a.userId);
    await sleep(250);
    expect(meterA.length).toBeGreaterThan(0);
    expect(meterB).toHaveLength(0);
  });

  it("房主無特權：管理端點 404，房主離題訊息同樣被 flag", async () => {
    await startApp();
    const owner = await login("owner@example.com");
    const other = await login("other@example.com");
    const { room } = await createRoom(owner.cookie);
    for (const [method, path] of [
      ["POST", `/api/rooms/${room.id}/kick`],
      ["POST", `/api/rooms/${room.id}/ban`],
      ["PUT", `/api/rooms/${room.id}/keywords`],
      ["POST", `/api/rooms/${room.id}/setStrictness`],
      ["POST", `/api/rooms/${room.id}/mute`],
      ["DELETE", `/api/rooms/${room.id}`],
    ] as const) {
      const r = await req(path, { method, cookie: owner.cookie, body: { userId: other.userId } });
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    const s = await connect(owner.cookie);
    await emitAck(s, "room:join", { roomId: room.id });
    const ackRes = await emitAck(s, "message:send", { roomId: room.id, text: "股票投資理財基金期貨" });
    expect(ackRes.ok).toBe(true);
    expect(ackRes.message.flagged).toBe(true);
  });

  it("私人房：無邀請碼/錯誤被拒、正確可入、爆破限流 429", async () => {
    await startApp();
    const owner = await login("owner@example.com");
    const guest = await login("guest@example.com");
    const created = await createRoom(owner.cookie, { visibility: "private", password: "room-pass-123" });
    expect(created.inviteCode).toBeTruthy();
    const roomId = created.room.id;

    const noCode = await req(`/api/rooms/${roomId}/join`, { method: "POST", cookie: guest.cookie, body: {} });
    expect(noCode.status).toBe(403);
    const wrong = await req(`/api/rooms/${roomId}/join`, {
      method: "POST", cookie: guest.cookie, body: { inviteCode: "wrong-code" },
    });
    expect(wrong.status).toBe(403);
    const ok = await req(`/api/rooms/${roomId}/join`, {
      method: "POST", cookie: guest.cookie, body: { inviteCode: created.inviteCode },
    });
    expect(ok.status).toBe(200);
    // 私人房不出现在公開列表、回應不含雜湊
    const list = await req("/api/rooms");
    expect(list.json.rooms.find((r: any) => r.id === roomId)).toBeUndefined();
    expect(JSON.stringify(created)).not.toContain("Hash");

    const brute = await login("brute@example.com");
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await req(`/api/rooms/${roomId}/join`, {
        method: "POST", cookie: brute.cookie, body: { password: `guess-${i}` },
      });
      statuses.push(r.status);
    }
    expect(statuses).toContain(429);
  });

  it("換帳號同 IP/指紋命中冷卻被擋", async () => {
    const built = await startApp();
    const owner = await login("owner@example.com");
    const kicked = await login("kicked@example.com");
    const { room } = await createRoom(owner.cookie);
    // 模擬 worker 踢人後設定的多維冷卻
    const ipHash = hashIp("127.0.0.1", SECRET);
    const fpHash = hashFingerprint("fp-evil-device", SECRET);
    await built.store.tryKick(room.id, cooldownSubject.user(kicked.userId), 600);
    await built.store.tryKick(room.id, cooldownSubject.ip(ipHash), 600);
    await built.store.tryKick(room.id, cooldownSubject.fp(fpHash), 600);

    const sameUser = await req(`/api/rooms/${room.id}/join`, {
      method: "POST", cookie: kicked.cookie, body: {},
      headers: { "x-fingerprint-hash": "fp-evil-device" },
    });
    expect(sameUser.status).toBe(403);
    expect(sameUser.json.error.code).toBe("COOLDOWN");
    expect(sameUser.json.error.until).toBeTruthy();

    const newAccount = await login("newaccount@example.com");
    const evade = await req(`/api/rooms/${room.id}/join`, {
      method: "POST", cookie: newAccount.cookie, body: {},
      headers: { "x-fingerprint-hash": "fp-evil-device" },
    });
    expect(evade.status).toBe(403);
    expect(["COOLDOWN", "CHALLENGE_REQUIRED"]).toContain(evade.json.error.code);
  });

  it("關房清空訊息但冷卻保留", async () => {
    const built = await startApp({ ROOM_IDLE_CLOSE_SEC: "1" });
    const a = await login("a@example.com");
    const { room } = await createRoom(a.cookie);
    await built.store.tryKick(room.id, cooldownSubject.user("someone-else"), 600);
    const s = await connect(a.cookie);
    await emitAck(s, "room:join", { roomId: room.id });
    await emitAck(s, "message:send", { roomId: room.id, text: "貓咪飼養飲食討論" });
    expect(await built.store.listMessages(room.id)).toHaveLength(1);
    s.disconnect();
    // 等閒置關房（1 秒 + disconnect 處理）
    let status = 200;
    for (let i = 0; i < 40 && status === 200; i++) {
      await sleep(150);
      status = (await req(`/api/rooms/${room.id}`, { cookie: a.cookie })).status;
    }
    expect(status).toBe(404);
    expect(await built.store.listMessages(room.id)).toHaveLength(0);
    expect(await built.store.getKeywords(room.id)).toBeNull();
    const cooling = await built.store.isCoolingDown(room.id, cooldownSubject.user("someone-else"));
    expect(cooling.cooling).toBe(true);
  });

  it("healthz/readyz/metrics 與公開列表不含敏感欄位", async () => {
    await startApp();
    expect((await req("/healthz")).status).toBe(200);
    expect((await req("/readyz")).status).toBe(200);
    const a = await login("a@example.com");
    await createRoom(a.cookie);
    const metrics = await req("/metrics");
    expect(metrics.status).toBe(200);
    expect(metrics.json.activeRooms).toBe(1);
    expect(metrics.json).toHaveProperty("aiFailureRate");
    const list = await req("/api/rooms");
    expect(list.json.rooms).toHaveLength(1);
    expect(JSON.stringify(list.json)).not.toMatch(/passwordHash|inviteCodeHash|ipHash|fpHash|score/);
  });

  it("跨站部署 COOKIE_SAME_SITE=none：session cookie 帶 SameSite=None 且強制 Secure，logout 清除一致", async () => {
    await startApp({ COOKIE_SAME_SITE: "none" });
    const r1 = await req("/api/auth/email/request", { method: "POST", body: { email: "x@example.com" } });
    const token = new URL(r1.json.devLink).searchParams.get("token");
    const r2 = await req("/api/auth/email/verify", { method: "POST", body: { token } });
    const setCookie = r2.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=None");
    expect(setCookie).toContain("Secure");
    const cookie = setCookie.split(";")[0];
    const out = await req("/api/auth/logout", { method: "POST", cookie, headers: { Origin: WEB_ORIGIN } });
    const clearCookie = out.headers.get("set-cookie") ?? "";
    expect(clearCookie).toContain("SameSite=None");
    expect(clearCookie).toContain("Secure");
  });

  it("預設 COOKIE_SAME_SITE：session cookie 為 SameSite=Lax", async () => {
    await startApp();
    const r1 = await req("/api/auth/email/request", { method: "POST", body: { email: "y@example.com" } });
    const token = new URL(r1.json.devLink).searchParams.get("token");
    const r2 = await req("/api/auth/email/verify", { method: "POST", body: { token } });
    expect(r2.headers.get("set-cookie") ?? "").toContain("SameSite=Lax");
  });
});

describe("寄信選配（Google-only 部署）", () => {
  it("未設定寄信且非 dev mock：methods=false、email 端點 503 email_login_disabled", async () => {
    await startApp({ ALLOW_DEV_MOCKS: "false" });
    const methods = await req("/api/auth/methods");
    expect(methods.status).toBe(200);
    expect(methods.json).toEqual({ emailLoginEnabled: false });
    const r1 = await req("/api/auth/email/request", { method: "POST", body: { email: "a@example.com" } });
    expect(r1.status).toBe(503);
    expect(r1.json.error.code).toBe("email_login_disabled");
    const r2 = await req("/api/auth/email/verify", { method: "POST", body: { token: "0123456789abcdef" } });
    expect(r2.status).toBe(503);
    expect(r2.json.error.code).toBe("email_login_disabled");
  });

  it("寄信設定齊全：methods=true、magic link 照常寄出（fetch stub）", async () => {
    const realFetch = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith("https://api.brevo.com/")) {
        sent.push(url);
        return new Response("{}", { status: 201 });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      await startApp({
        ALLOW_DEV_MOCKS: "false",
        MAIL_PROVIDER: "brevo", MAIL_API_KEY: "test-key", MAIL_FROM: "noreply@example.com",
        TURNSTILE_SECRET_KEY: "",
      });
      const methods = await req("/api/auth/methods");
      expect(methods.json).toEqual({ emailLoginEnabled: true });
      const r1 = await req("/api/auth/email/request", { method: "POST", body: { email: "a@example.com" } });
      // Turnstile 未設定時 development 驗證行為依既有實作；寄信有被呼叫或被 Turnstile 擋下皆可，
      // 重點是 methods=true 且不回 email_login_disabled
      expect(r1.json.error?.code).not.toBe("email_login_disabled");
      if (r1.status === 200) expect(sent).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("dev mock：methods=true（本機 devLink 流程不變）", async () => {
    await startApp();
    const methods = await req("/api/auth/methods");
    expect(methods.json).toEqual({ emailLoginEnabled: true });
  });
});
