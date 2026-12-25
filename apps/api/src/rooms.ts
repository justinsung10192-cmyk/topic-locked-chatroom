/**
 * 房間 REST。絕對禁止房主管理端點：本檔不實作 kick/ban/updateKeywords/
 * setStrictness/解封/禁言任何路由（未定義路由由 Fastify 回 404）。
 * 回應永不含他人分數、密碼/邀請碼雜湊、ipHash/fpHash。
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createRoomInput, joinRoomInput, ERROR_CODES, type RoomSummary } from "@tlc/shared";
import { generateInviteCode, hashInviteCode, hashPassword, verifyPassword } from "@tlc/security";
import { assessRisk } from "@tlc/moderation";
import { generateKeywords } from "@tlc/ai-adapter";
import type { AppContext } from "./context.js";
import { apiError } from "./context.js";
import { cooldownSubject, GLOBAL_COOLDOWN_ROOM } from "./store.js";
import type { RoomRecord } from "./db.js";

export const ROOM_LIMITS = {
  createPerAccountHour: 5,
  createPerAccountDay: 20,
  createPerIpHour: 10,
  maxActiveRoomsPerCreator: 3,
  joinPerUserMinute: 30,
  privateJoinFailuresPer5Min: 5,
} as const;

const fingerprintHeader = (req: FastifyRequest) => {
  const v = req.headers["x-fingerprint-hash"];
  return typeof v === "string" ? v.slice(0, 256) : undefined;
};

async function toSummary(ctx: AppContext, room: RoomRecord): Promise<RoomSummary> {
  const members = await ctx.store.listMembers(room.id);
  return {
    id: room.id, topic: room.topic, description: room.description,
    visibility: room.visibility, memberCount: members.length,
    createdAt: room.createdAt, createdBy: room.createdBy,
    degradedKeywords: room.degradedKeywords,
  };
}

/** 冷卻/風險檢查：回 null 表示可通行，否則回要送出的錯誤 */
async function cooldownGate(
  ctx: AppContext, roomId: string, userId: string, ipHash: string, fpHash: string,
  turnstileToken: string | undefined, req: FastifyRequest,
): Promise<{ status: number; body: unknown } | null> {
  const [u, ip, fp] = await Promise.all([
    ctx.store.isCoolingDown(roomId, cooldownSubject.user(userId)),
    ctx.store.isCoolingDown(roomId, cooldownSubject.ip(ipHash)),
    ctx.store.isCoolingDown(roomId, cooldownSubject.fp(fpHash)),
  ]);
  if (!u.cooling && !ip.cooling && !fp.cooling) return null;
  const risk = assessRisk({
    userCooldown: u.cooling,
    ipCooldown: ip.cooling,
    fingerprintCooldown: fp.cooling,
    // 只有 IP 命中（可能是共享 IP）時標記，讓 assessRisk 不單獨 block
    sharedIpSignal: ip.cooling && !u.cooling && !fp.cooling,
  });
  const until = Math.max(u.until ?? 0, ip.until ?? 0, fp.until ?? 0) || null;
  if (risk.action === "block") {
    return { status: 403, body: apiError(ERROR_CODES.COOLDOWN, "cooldown active", { until }) };
  }
  if (risk.action === "challenge") {
    if (turnstileToken && (await ctx.verifyTurnstile(turnstileToken, ctx.clientIp(req)))) return null;
    return { status: 403, body: apiError(ERROR_CODES.CHALLENGE_REQUIRED, "turnstile challenge required", { until }) };
  }
  return null;
}

const safeEqualHex = (a: string, b: string) => {
  const ba = Buffer.from(a); const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

export function registerRoomRoutes(fastify: FastifyInstance, ctx: AppContext) {
  const { env } = ctx;

  fastify.get("/api/rooms", async (_req, reply) => {
    const rooms = await ctx.db.rooms.listPublic(100);
    const summaries = await Promise.all(rooms.map((r) => toSummary(ctx, r)));
    return reply.send({ rooms: summaries });
  });

  fastify.post("/api/rooms", async (req, reply) => {
    const user = await ctx.sessionUser(req);
    if (!user) return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "login required"));
    const parsed = createRoomInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(apiError(ERROR_CODES.VALIDATION, "invalid room input"));
    const input = parsed.data;
    const ipHash = ctx.ipHashOf(req);
    const fpHash = ctx.fpHashOf(fingerprintHeader(req));

    if (!(await ctx.verifyTurnstile(input.turnstileToken, ctx.clientIp(req)))) {
      return reply.code(403).send(apiError(ERROR_CODES.TURNSTILE_FAILED, "turnstile verification failed"));
    }
    // 冷卻中禁建房（全域冷卻 subject）
    const gate = await cooldownGate(ctx, GLOBAL_COOLDOWN_ROOM, user.id, ipHash, fpHash, input.turnstileToken, req);
    if (gate) return reply.code(gate.status).send(gate.body);

    const [hour, day, byIp] = await Promise.all([
      ctx.store.rateLimit(`create-room-user-h:${user.id}`, ROOM_LIMITS.createPerAccountHour, 3600),
      ctx.store.rateLimit(`create-room-user-d:${user.id}`, ROOM_LIMITS.createPerAccountDay, 86400),
      ctx.store.rateLimit(`create-room-ip:${ipHash}`, ROOM_LIMITS.createPerIpHour, 3600),
    ]);
    const limited = [hour, day, byIp].find((r) => !r.allowed);
    if (limited) {
      return reply.code(429).send(apiError(ERROR_CODES.RATE_LIMITED, "room creation rate limited",
        { retryAfterSec: limited.retryAfterSec }));
    }
    if ((await ctx.db.rooms.countActiveByCreator(user.id)) >= ROOM_LIMITS.maxActiveRoomsPerCreator) {
      return reply.code(429).send(apiError(ERROR_CODES.RATE_LIMITED, "too many active rooms for this account"));
    }
    if ((await ctx.db.rooms.countActive()) >= env.MAX_ACTIVE_ROOMS) {
      return reply.code(503).send(apiError(ERROR_CODES.ROOM_FULL, "global active room limit reached"));
    }

    const kw = await generateKeywords(ctx.provider, input.topic, input.description);
    const roomId = randomUUID();
    let inviteCode: string | undefined;
    let inviteCodeHash: string | null = null;
    let passwordHash: string | null = null;
    if (input.visibility === "private") {
      const gen = generateInviteCode();
      inviteCode = gen.code;
      inviteCodeHash = gen.codeHash;
      if (input.password) passwordHash = await hashPassword(input.password);
    }
    const room = await ctx.db.rooms.create({
      id: roomId, topic: input.topic, description: input.description,
      visibility: input.visibility, createdBy: user.id, createdAt: ctx.now(),
      inviteCodeHash, passwordHash, degradedKeywords: kw.degraded,
    });
    await ctx.store.setKeywords(roomId, {
      onTopicKeywords: kw.onTopicKeywords, offTopicKeywords: kw.offTopicKeywords,
      scopeSummary: kw.scopeSummary, degraded: kw.degraded,
      topic: input.topic, description: input.description,
    });
    await ctx.store.addActiveRoom(roomId);
    await ctx.store.addMember(roomId, {
      userId: user.id, displayName: user.displayName, ipHash, fpHash,
      joinedAt: ctx.now(), lastSeenAt: ctx.now(),
    });
    ctx.onMemberJoined(roomId);
    await ctx.db.audit.insert({
      type: "room.create", actorId: user.id, roomId,
      summary: `room created visibility=${input.visibility} degradedKeywords=${kw.degraded}`, at: ctx.now(),
    });
    const body: Record<string, unknown> = { room: await toSummary(ctx, room) };
    if (inviteCode) body.inviteCode = inviteCode; // 僅此一次回傳
    return reply.code(201).send(body);
  });

  fastify.post("/api/rooms/:id/join", async (req, reply) => {
    const user = await ctx.sessionUser(req);
    if (!user) return reply.code(401).send(apiError(ERROR_CODES.UNAUTHORIZED, "login required"));
    const { id } = req.params as { id: string };
    // strict schema：夾帶他人 userId 等欄位直接 400（IDOR 防護）
    const parsed = joinRoomInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(apiError(ERROR_CODES.VALIDATION, "invalid join input"));
    const room = await ctx.db.rooms.find(id);
    if (!room || room.status !== "active") {
      return reply.code(404).send(apiError(ERROR_CODES.NOT_FOUND, "room not found"));
    }
    const joinLimit = await ctx.store.rateLimit(`join-room-user:${user.id}`, ROOM_LIMITS.joinPerUserMinute, 60);
    if (!joinLimit.allowed) {
      return reply.code(429).send(apiError(ERROR_CODES.RATE_LIMITED, "join rate limited",
        { retryAfterSec: joinLimit.retryAfterSec }));
    }
    const ipHash = ctx.ipHashOf(req);
    const fpHash = ctx.fpHashOf(fingerprintHeader(req));
    const gate = await cooldownGate(ctx, id, user.id, ipHash, fpHash, parsed.data.turnstileToken, req);
    if (gate) return reply.code(gate.status).send(gate.body);

    const already = await ctx.store.getMember(id, user.id);
    if (!already) {
      const members = await ctx.store.listMembers(id);
      if (members.length >= env.MAX_ROOM_MEMBERS) {
        return reply.code(403).send(apiError(ERROR_CODES.ROOM_FULL, "room is full"));
      }
      if (room.visibility === "private") {
        const { inviteCode, password } = parsed.data;
        let ok = false;
        if (inviteCode && room.inviteCodeHash) ok = safeEqualHex(hashInviteCode(inviteCode), room.inviteCodeHash);
        if (!ok && password && room.passwordHash) ok = await verifyPassword(room.passwordHash, password);
        if (!ok) {
          // 嚴格限流防爆破：只計失敗，超過回 429
          const fail = await ctx.store.rateLimit(
            `join-private-fail:${id}:${ipHash}:${user.id}`, ROOM_LIMITS.privateJoinFailuresPer5Min, 300);
          if (!fail.allowed) {
            return reply.code(429).send(apiError(ERROR_CODES.RATE_LIMITED, "too many failed attempts",
              { retryAfterSec: fail.retryAfterSec }));
          }
          return reply.code(403).send(apiError(ERROR_CODES.FORBIDDEN, "invalid invite code or password"));
        }
      }
    }
    await ctx.store.addMember(id, {
      userId: user.id, displayName: user.displayName, ipHash, fpHash,
      joinedAt: ctx.now(), lastSeenAt: ctx.now(),
    });
    ctx.onMemberJoined(id);
    const messages = await ctx.store.listMessages(id, env.REVIEW_WINDOW_MESSAGES);
    return reply.send({ room: await toSummary(ctx, room), messages });
  });

  fastify.get("/api/rooms/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const room = await ctx.db.rooms.find(id);
    if (!room || room.status !== "active") {
      return reply.code(404).send(apiError(ERROR_CODES.NOT_FOUND, "room not found"));
    }
    const user = await ctx.sessionUser(req);
    const member = user ? await ctx.store.getMember(id, user.id) : null;
    if (room.visibility === "private" && !member) {
      return reply.code(403).send(apiError(ERROR_CODES.FORBIDDEN, "private room"));
    }
    const body: Record<string, unknown> = { room: await toSummary(ctx, room) };
    if (member) body.messages = await ctx.store.listMessages(id, env.REVIEW_WINDOW_MESSAGES);
    return reply.send(body);
  });
}
