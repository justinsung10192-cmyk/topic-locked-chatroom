import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import type { Server } from "socket.io";
import { Redis } from "ioredis";
import {
  EVENTS, ERROR_CODES, LIMITS, REDIS_KEYS, meterChannel, parseEnv, roomChannel,
  type Env,
} from "@tlc/shared";
import {
  createLogger, createTurnstileVerifier, extractClientIp, hashFingerprint, hashIp,
  isOriginAllowed, securityHeaders,
} from "@tlc/security";
import { createOpenAICompatibleProvider, type LLMProvider } from "@tlc/ai-adapter";
import { createStore, type Store } from "./store.js";
import { createDb, type Db } from "./db.js";
import { parseCookieHeader, registerAuthRoutes, SESSION_COOKIE, verifySessionValue } from "./auth.js";
import { registerRoomRoutes } from "./rooms.js";
import { attachSocket } from "./socket.js";
import { runEmbeddedReview } from "./embedded-review.js";
import { apiError, type AppContext, type Metrics, type WorkerEvent } from "./context.js";

const log = createLogger("api");

export interface BuildAppOptions {
  /** env overrides（字串值，合併 process.env 後 parseEnv） */
  env?: Record<string, string | number | boolean | undefined>;
  /** 注入 AI provider stub；undefined 時依 AI_API_KEY 建立，無 key 為 null（降級） */
  provider?: LLMProvider | null;
  nowFn?: () => number;
  store?: Store;
  db?: Db;
  onWorkerEvent?: (event: WorkerEvent) => void;
}

export interface BuiltApp {
  fastify: FastifyInstance;
  io: Server;
  store: Store;
  db: Db;
  env: Env;
  metrics: Metrics;
  handleWorkerEvent: (event: WorkerEvent) => Promise<void>;
  runEmbeddedReviewOnce: () => Promise<void>;
  close: () => Promise<void>;
}

export async function buildApp(options: BuildAppOptions | Record<string, string | undefined> = {}): Promise<BuiltApp> {
  const opts: BuildAppOptions =
    ("env" in options || "provider" in options || "nowFn" in options || "store" in options || "db" in options)
      ? (options as BuildAppOptions)
      : { env: options as Record<string, string | undefined> };

  const envSource: Record<string, string | undefined> = { ...process.env };
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v !== undefined) envSource[k] = String(v);
  }
  const env = parseEnv(envSource);
  const now = opts.nowFn ?? (() => Date.now());
  const store = opts.store ?? createStore(env);
  const db = opts.db ?? createDb(env);
  await db.init();

  const provider: LLMProvider | null = opts.provider !== undefined
    ? opts.provider
    : env.AI_API_KEY
      ? createOpenAICompatibleProvider({
          baseUrl: env.AI_BASE_URL, apiKey: env.AI_API_KEY, model: env.AI_MODEL,
          timeoutMs: env.AI_TIMEOUT_MS, maxConcurrency: env.AI_MAX_CONCURRENCY,
        })
      : null;

  const metrics: Metrics = {
    startedAt: now(), messagesTotal: 0, hardViolationsBlocked: 0, aiCalls: 0, aiFailures: 0,
  };
  const trustedProxies = env.TRUSTED_PROXIES.split(",").map((s) => s.trim()).filter(Boolean);
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const fastify = Fastify({ bodyLimit: LIMITS.jsonBodyBytes, trustProxy: false, logger: false });
  await fastify.register(cookie);

  // ctx 先建骨架，io 相關函數在 attachSocket 後補上（handleWorkerEvent 閉包讀 ioRef）
  let ioRef: Server | null = null;

  // development 未設 secret 且未開 dev mocks 時 createTurnstileVerifier 會拋錯；
  // 此時改為一律驗證失敗（安全預設），不讓 api 無法啟動。production 由 parseEnv 先擋。
  let turnstileVerifier: (token: string, ip?: string) => Promise<boolean>;
  try {
    turnstileVerifier = createTurnstileVerifier(env);
  } catch {
    log.warn("turnstile not configured: verification will always fail");
    turnstileVerifier = async () => false;
  }

  const ctx: AppContext = {
    env, store, db, provider, now, metrics,
    verifyTurnstile: (token, ip) => turnstileVerifier(token ?? "", ip),
    clientIp: (req: FastifyRequest) =>
      extractClientIp(req.headers as Record<string, string | string[] | undefined>, req.ip, trustedProxies),
    ipHashOf: (req: FastifyRequest) =>
      hashIp(extractClientIp(req.headers as Record<string, string | string[] | undefined>, req.ip, trustedProxies), env.IP_HMAC_SECRET),
    ipHashFrom: (headers, remoteAddress) =>
      hashIp(extractClientIp(headers, remoteAddress, trustedProxies), env.IP_HMAC_SECRET),
    fpHashOf: (raw) => hashFingerprint(raw ?? "unknown", env.IP_HMAC_SECRET),
    sessionUser: async (req: FastifyRequest) => {
      const cookies = parseCookieHeader(req.headers.cookie);
      const userId = verifySessionValue(cookies[SESSION_COOKIE], env, now());
      if (!userId) return null;
      return db.users.findById(userId);
    },
    onMemberJoined: (roomId) => {
      const t = idleTimers.get(roomId);
      if (t) { clearTimeout(t); idleTimers.delete(roomId); }
    },
    onRoomEmpty: (roomId) => {
      if (idleTimers.has(roomId)) return;
      const t = setTimeout(() => {
        idleTimers.delete(roomId);
        void ctx.closeRoomNow(roomId).catch((e) => log.error("idle close failed", { err: String(e) }));
      }, env.ROOM_IDLE_CLOSE_SEC * 1000);
      t.unref?.();
      idleTimers.set(roomId, t);
    },
    closeRoomNow: async (roomId) => {
      const room = await db.rooms.find(roomId);
      if (!room || room.status !== "active") return;
      await store.clearRoom(roomId); // 清訊息/關鍵字/成員；冷卻保留
      await db.rooms.updateStatus(roomId, "closed");
      await db.audit.insert({ type: "room.close", actorId: null, roomId, summary: "room closed (idle)", at: now() });
      ioRef?.to(roomChannel(roomId)).emit(EVENTS.roomClosed, { roomId });
    },
    handleWorkerEvent: async (event) => {
      opts.onWorkerEvent?.(event);
      if (!ioRef) return;
      switch (event.type) {
        case "message:updated":
          ioRef.to(roomChannel(event.roomId)).emit(EVENTS.messageUpdated, event.message);
          break;
        case "meter:update":
          // 只送本人私有頻道，永不廣播
          ioRef.to(meterChannel(event.userId, event.roomId)).emit(EVENTS.meterUpdate, event.meter);
          break;
        case "kicked": {
          ioRef.to(meterChannel(event.userId, event.roomId)).emit(EVENTS.kicked,
            { roomId: event.roomId, until: event.until });
          const sockets = await ioRef.in(meterChannel(event.userId, event.roomId)).fetchSockets();
          for (const s of sockets) {
            (s.data as { rooms?: Set<string> }).rooms?.delete(event.roomId);
            await s.leave(roomChannel(event.roomId));
            await s.leave(meterChannel(event.userId, event.roomId));
          }
          const { remaining } = await store.removeMember(event.roomId, event.userId);
          ioRef.to(roomChannel(event.roomId)).emit(EVENTS.roomMembers,
            { roomId: event.roomId, memberCount: remaining });
          if (remaining === 0) ctx.onRoomEmpty(event.roomId);
          break;
        }
        case "room:closed":
          ioRef.to(roomChannel(event.roomId)).emit(EVENTS.roomClosed, { roomId: event.roomId });
          break;
        case "review:stats":
          metrics.aiCalls += event.aiCalls;
          metrics.aiFailures += event.aiFailures;
          break;
      }
    },
  };

  /* ---- 安全中介 ---- */
  fastify.addHook("onRequest", async (req, reply) => {
    for (const [k, v] of Object.entries(securityHeaders())) reply.header(k, v);
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, [env.WEB_ORIGIN])) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-allow-credentials", "true");
      reply.header("access-control-allow-headers", "content-type, x-fingerprint-hash");
      reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
      reply.header("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      if (origin && !isOriginAllowed(origin, [env.WEB_ORIGIN])) {
        return reply.code(403).send(apiError(ERROR_CODES.FORBIDDEN, "origin not allowed"));
      }
      return reply.code(204).send();
    }
    // CSRF：非 GET 且帶 Origin 必須在白名單
    if (req.method !== "GET" && origin && !isOriginAllowed(origin, [env.WEB_ORIGIN])) {
      return reply.code(403).send(apiError(ERROR_CODES.FORBIDDEN, "origin not allowed"));
    }
    // 全域限流（健康檢查除外）
    if (req.url !== "/healthz" && req.url !== "/readyz") {
      const r = await store.rateLimit(`global:${ctx.ipHashOf(req)}`, 600, 60);
      if (!r.allowed) {
        return reply.code(429).send(apiError(ERROR_CODES.RATE_LIMITED, "rate limited", { retryAfterSec: r.retryAfterSec }));
      }
    }
  });

  fastify.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status === 413) return reply.code(413).send(apiError(ERROR_CODES.VALIDATION, "body too large"));
    if (status >= 400 && status < 500) return reply.code(status).send(apiError(ERROR_CODES.VALIDATION, "bad request"));
    log.error("unhandled error", { err: String(err) });
    return reply.code(500).send(apiError("INTERNAL", "internal error"));
  });
  fastify.setNotFoundHandler((_req, reply) =>
    reply.code(404).send(apiError(ERROR_CODES.NOT_FOUND, "not found")));

  /* ---- 健康 / 指標 ---- */
  fastify.get("/healthz", async () => ({ ok: true }));
  fastify.get("/readyz", async (_req, reply) => {
    const [storeOk, dbOk] = await Promise.all([store.ping(), db.ping()]);
    return reply.code(storeOk && dbOk ? 200 : 503).send({ ok: storeOk && dbOk, store: storeOk, db: dbOk });
  });
  fastify.get("/metrics", async () => {
    const [activeRooms, dirtyRooms] = await Promise.all([store.listActiveRooms(), store.dirtyCount()]);
    return {
      uptimeSec: Math.floor((now() - metrics.startedAt) / 1000),
      activeRooms: activeRooms.length,
      dirtyRooms,
      messagesTotal: metrics.messagesTotal,
      hardViolationsBlocked: metrics.hardViolationsBlocked,
      aiCalls: metrics.aiCalls,
      aiFailures: metrics.aiFailures,
      aiFailureRate: metrics.aiCalls > 0 ? metrics.aiFailures / metrics.aiCalls : 0,
    };
  });

  registerAuthRoutes(fastify, ctx);
  registerRoomRoutes(fastify, ctx);

  const { io, close: closeSocket } = attachSocket(fastify, ctx);
  ioRef = io;

  /* ---- worker 事件訂閱（Redis Pub/Sub） ---- */
  let subClient: Redis | null = null;
  if (env.REDIS_URL && store.redis) {
    subClient = store.redis.duplicate();
    await subClient.subscribe(REDIS_KEYS.workerEvents);
    subClient.on("message", (_channel, raw) => {
      try {
        const event = JSON.parse(raw) as WorkerEvent;
        void ctx.handleWorkerEvent(event).catch((e) => log.error("worker event failed", { err: String(e) }));
      } catch { /* 忽略格式錯誤事件 */ }
    });
  }

  /* ---- dev 內嵌複查排程 ---- */
  let embeddedTimer: ReturnType<typeof setInterval> | null = null;
  if (env.WORKER_EMBEDDED) {
    embeddedTimer = setInterval(() => {
      void runEmbeddedReview(ctx).catch((e) => log.error("embedded review failed", { err: String(e) }));
    }, env.REVIEW_INTERVAL_MS);
    embeddedTimer.unref?.();
  }

  return {
    fastify, io, store, db, env, metrics,
    handleWorkerEvent: ctx.handleWorkerEvent,
    runEmbeddedReviewOnce: () => runEmbeddedReview(ctx),
    close: async () => {
      if (embeddedTimer) clearInterval(embeddedTimer);
      for (const t of idleTimers.values()) clearTimeout(t);
      idleTimers.clear();
      subClient?.disconnect();
      await closeSocket();
      await fastify.close();
      await store.close();
      await db.close();
    },
  };
}
