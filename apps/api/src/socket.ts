/**
 * Socket.io：握手驗 session cookie + Origin；儀表只送 meterChannel(userId, roomId)，
 * 永不廣播他人分數。硬違規不廣播、只回發送者；疑似離題照常廣播並標 flagged。
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Server, type Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import {
  EVENTS, ERROR_CODES, LIMITS, meterChannel, roomChannel, sendMessageInput,
  type ChatMessage,
} from "@tlc/shared";
import { detectHardViolation, isOriginAllowed, normalizeText } from "@tlc/security";
import { assessRisk, screenMessage } from "@tlc/moderation";
import type { AppContext } from "./context.js";
import { parseCookieHeader, SESSION_COOKIE, verifySessionValue } from "./auth.js";
import { cooldownSubject } from "./store.js";
import { computeMeter } from "./meter.js";

interface SocketData {
  userId: string;
  displayName: string;
  ipHash: string;
  fpHash: string;
  rooms: Set<string>;
}

type Ack = ((res: Record<string, unknown>) => void) | undefined;
const ack = (cb: Ack, res: Record<string, unknown>) => { if (typeof cb === "function") cb(res); };

export function attachSocket(fastify: FastifyInstance, ctx: AppContext): { io: Server; close: () => Promise<void> } {
  const { env } = ctx;
  const io = new Server(fastify.server, {
    cors: { origin: env.WEB_ORIGIN, credentials: true },
    maxHttpBufferSize: LIMITS.socketPayloadBytes,
  });

  let pubClient: Redis | null = null;
  let subClient: Redis | null = null;
  if (env.REDIS_URL && ctx.store.redis) {
    pubClient = ctx.store.redis.duplicate();
    subClient = ctx.store.redis.duplicate();
    io.adapter(createAdapter(pubClient, subClient));
  }

  io.use(async (socket, next) => {
    try {
      const origin = socket.handshake.headers.origin;
      if (origin && !isOriginAllowed(origin, [env.WEB_ORIGIN])) {
        return next(new Error(ERROR_CODES.FORBIDDEN));
      }
      const cookies = parseCookieHeader(socket.handshake.headers.cookie);
      const userId = verifySessionValue(cookies[SESSION_COOKIE], env, ctx.now());
      if (!userId) return next(new Error(ERROR_CODES.UNAUTHORIZED));
      const user = await ctx.db.users.findById(userId);
      if (!user) return next(new Error(ERROR_CODES.UNAUTHORIZED));
      const auth = (socket.handshake.auth ?? {}) as { fingerprintHash?: string };
      const data = socket.data as SocketData;
      data.userId = user.id;
      data.displayName = user.displayName;
      data.ipHash = ctx.ipHashFrom(
        socket.handshake.headers as Record<string, string | string[] | undefined>,
        socket.handshake.address || "unknown",
      );
      data.fpHash = ctx.fpHashOf(typeof auth.fingerprintHash === "string" ? auth.fingerprintHash.slice(0, 256) : undefined);
      data.rooms = new Set();
      next();
    } catch (e) {
      next(e instanceof Error ? e : new Error("unauthorized"));
    }
  });

  async function leaveRoom(socket: Socket, roomId: string) {
    const data = socket.data as SocketData;
    if (!data.rooms.has(roomId)) return;
    data.rooms.delete(roomId);
    await socket.leave(roomChannel(roomId));
    await socket.leave(meterChannel(data.userId, roomId));
    // 同一使用者還有其他 socket 在房內時不移除成員
    const sockets = await io.in(roomChannel(roomId)).fetchSockets();
    const stillPresent = sockets.some((s) => (s.data as SocketData).userId === data.userId);
    if (stillPresent) return;
    const { remaining } = await ctx.store.removeMember(roomId, data.userId);
    io.to(roomChannel(roomId)).emit(EVENTS.roomMembers, { roomId, memberCount: remaining });
    if (remaining === 0) ctx.onRoomEmpty(roomId);
  }

  io.on("connection", (socket) => {
    const data = socket.data as SocketData;

    socket.on(EVENTS.joinRoom, async (payload: unknown, cb?: Ack) => {
      try {
        const p = (payload ?? {}) as { roomId?: string; fingerprintHash?: string };
        if (!p.roomId || typeof p.roomId !== "string") {
          socket.emit(EVENTS.error, { code: ERROR_CODES.VALIDATION });
          return ack(cb, { ok: false, code: ERROR_CODES.VALIDATION });
        }
        const roomId = p.roomId;
        if (typeof p.fingerprintHash === "string") data.fpHash = ctx.fpHashOf(p.fingerprintHash.slice(0, 256));
        const room = await ctx.db.rooms.find(roomId);
        if (!room || room.status !== "active") {
          socket.emit(EVENTS.error, { code: ERROR_CODES.NOT_FOUND });
          return ack(cb, { ok: false, code: ERROR_CODES.NOT_FOUND });
        }
        const [u, ip, fp] = await Promise.all([
          ctx.store.isCoolingDown(roomId, cooldownSubject.user(data.userId)),
          ctx.store.isCoolingDown(roomId, cooldownSubject.ip(data.ipHash)),
          ctx.store.isCoolingDown(roomId, cooldownSubject.fp(data.fpHash)),
        ]);
        if (u.cooling || ip.cooling || fp.cooling) {
          const risk = assessRisk({
            userCooldown: u.cooling, ipCooldown: ip.cooling, fingerprintCooldown: fp.cooling,
            sharedIpSignal: ip.cooling && !u.cooling && !fp.cooling,
          });
          if (risk.action !== "allow") {
            const until = Math.max(u.until ?? 0, ip.until ?? 0, fp.until ?? 0) || null;
            const code = risk.action === "block" ? ERROR_CODES.COOLDOWN : ERROR_CODES.CHALLENGE_REQUIRED;
            socket.emit(EVENTS.error, { code, until });
            return ack(cb, { ok: false, code, until });
          }
        }
        let member = await ctx.store.getMember(roomId, data.userId);
        if (!member) {
          if (room.visibility === "private") {
            socket.emit(EVENTS.error, { code: ERROR_CODES.FORBIDDEN });
            return ack(cb, { ok: false, code: ERROR_CODES.FORBIDDEN });
          }
          const members = await ctx.store.listMembers(roomId);
          if (members.length >= env.MAX_ROOM_MEMBERS) {
            socket.emit(EVENTS.error, { code: ERROR_CODES.ROOM_FULL });
            return ack(cb, { ok: false, code: ERROR_CODES.ROOM_FULL });
          }
          await ctx.store.addMember(roomId, {
            userId: data.userId, displayName: data.displayName,
            ipHash: data.ipHash, fpHash: data.fpHash,
            joinedAt: ctx.now(), lastSeenAt: ctx.now(),
          });
          member = await ctx.store.getMember(roomId, data.userId);
        } else {
          // 更新最新 ip/fp 雜湊供 worker 踢人時設定冷卻 subject
          await ctx.store.addMember(roomId, { ...member, ipHash: data.ipHash, fpHash: data.fpHash, lastSeenAt: ctx.now() });
        }
        ctx.onMemberJoined(roomId);
        data.rooms.add(roomId);
        await socket.join(roomChannel(roomId));
        await socket.join(meterChannel(data.userId, roomId));
        const messages = await ctx.store.listMessages(roomId, env.REVIEW_WINDOW_MESSAGES);
        const memberCount = (await ctx.store.listMembers(roomId)).length;
        io.to(roomChannel(roomId)).emit(EVENTS.roomMembers, { roomId, memberCount });
        // 只送本人目前儀表
        const meter = await computeMeter(ctx.store, roomId, data.userId, ctx.now(), true);
        socket.emit(EVENTS.meterUpdate, meter);
        return ack(cb, { ok: true, messages, memberCount });
      } catch {
        socket.emit(EVENTS.error, { code: "INTERNAL" });
        return ack(cb, { ok: false, code: "INTERNAL" });
      }
    });

    socket.on(EVENTS.sendMessage, async (payload: unknown, cb?: Ack) => {
      try {
        const p = (payload ?? {}) as Record<string, unknown>;
        // 只取 roomId/text，夾帶 userId 等欄位一律忽略（IDOR 防護）
        const parsed = sendMessageInput.safeParse({ roomId: p.roomId, text: p.text });
        if (!parsed.success) {
          socket.emit(EVENTS.error, { code: ERROR_CODES.VALIDATION });
          return ack(cb, { ok: false, code: ERROR_CODES.VALIDATION });
        }
        const { roomId, text } = parsed.data;
        if (!data.rooms.has(roomId)) {
          socket.emit(EVENTS.error, { code: ERROR_CODES.FORBIDDEN });
          return ack(cb, { ok: false, code: ERROR_CODES.FORBIDDEN });
        }
        const limit = await ctx.store.rateLimit(`msg-user:${data.userId}`, 30, 60);
        if (!limit.allowed) {
          socket.emit(EVENTS.error, { code: ERROR_CODES.RATE_LIMITED, retryAfterSec: limit.retryAfterSec });
          return ack(cb, { ok: false, code: ERROR_CODES.RATE_LIMITED, retryAfterSec: limit.retryAfterSec });
        }
        const kw = await ctx.store.getKeywords(roomId);
        if (!kw) {
          socket.emit(EVENTS.error, { code: ERROR_CODES.NOT_FOUND });
          return ack(cb, { ok: false, code: ERROR_CODES.NOT_FOUND });
        }
        const normalized = normalizeText(text).text;
        const hard = detectHardViolation(text);
        if (hard) {
          ctx.metrics.hardViolationsBlocked += 1;
          await ctx.store.addHardViolation(roomId, data.userId, { at: ctx.now(), kind: hard.kind });
          await ctx.db.audit.insert({
            type: "message.hard_violation", actorId: data.userId, roomId,
            summary: `hard violation blocked kind=${hard.kind}`, at: ctx.now(),
          });
          // 不廣播、不入滑動視窗；只通知發送者 + 本人儀表
          socket.emit(EVENTS.messageBlocked, { roomId, code: ERROR_CODES.HARD_VIOLATION, kind: hard.kind });
          const meter = await computeMeter(ctx.store, roomId, data.userId, ctx.now(), true);
          io.to(meterChannel(data.userId, roomId)).emit(EVENTS.meterUpdate, meter);
          return ack(cb, { ok: false, code: ERROR_CODES.HARD_VIOLATION, kind: hard.kind });
        }
        const screen = screenMessage(normalized, kw);
        const message: ChatMessage = {
          id: randomUUID(), roomId, userId: data.userId, displayName: data.displayName,
          text, at: ctx.now(),
          flagged: screen.suspectedOffTopic,
          reviewStatus: screen.suspectedOffTopic ? "pending" : "none",
          severity: null,
        };
        await ctx.store.pushMessage(roomId, message);
        await ctx.store.markDirty(roomId);
        ctx.metrics.messagesTotal += 1;
        io.to(roomChannel(roomId)).emit(EVENTS.messageNew, message);
        const meter = await computeMeter(ctx.store, roomId, data.userId, ctx.now(), true);
        io.to(meterChannel(data.userId, roomId)).emit(EVENTS.meterUpdate, meter);
        return ack(cb, { ok: true, message });
      } catch {
        socket.emit(EVENTS.error, { code: "INTERNAL" });
        return ack(cb, { ok: false, code: "INTERNAL" });
      }
    });

    socket.on(EVENTS.leaveRoom, async (payload: unknown, cb?: Ack) => {
      const p = (payload ?? {}) as { roomId?: string };
      if (p.roomId) await leaveRoom(socket, p.roomId);
      return ack(cb, { ok: true });
    });

    socket.on("disconnect", () => {
      void (async () => {
        for (const roomId of [...data.rooms]) await leaveRoom(socket, roomId);
      })();
    });
  });

  return {
    io,
    close: async () => {
      // 不用 io.close()（會連帶關 http server 與 fastify.close() 衝突）
      io.disconnectSockets(true);
      io.engine.close();
      pubClient?.disconnect();
      subClient?.disconnect();
    },
  };
}
