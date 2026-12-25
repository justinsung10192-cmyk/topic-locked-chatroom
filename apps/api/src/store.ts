/**
 * Store 抽象：Redis（正式）與 Memory（dev/test）。
 *
 * 資料形狀（與 apps/worker/src/store.ts 對齊，兩邊必須一致）：
 * - REDIS_KEYS.roomMessages(roomId) : string，JSON 陣列 ChatMessage[]（滑動視窗，trim 至 REVIEW_WINDOW_MESSAGES*2）
 * - REDIS_KEYS.roomMembers(roomId)  : string，JSON { members: MemberRecord[], emptySince: number|null }
 * - REDIS_KEYS.roomKeywords(roomId) : string，JSON RoomKeywordsRecord
 * - REDIS_KEYS.roomActive           : set<roomId>
 * - REDIS_KEYS.roomDirty            : set<roomId>（有新訊息待複查）
 * - REDIS_KEYS.meterHistory(r,u)    : string，JSON {at,score}[]（上限 60）
 * - REDIS_KEYS.hardViolations(r,u)  : string，JSON {at,kind}[]（上限 50）
 * - 冷卻經 moderation createKickGuard（key 由其以 REDIS_KEYS.cooldown 產生），
 *   subject 形狀：`user:<userId>` / `ip:<ipHash>` / `fp:<fpHash>`；
 *   全域（禁建房）冷卻用 roomId = GLOBAL_COOLDOWN_ROOM。
 * - 限流經 security createRateLimiter。
 * 聊天原文只存在此滑動視窗（短 TTL），永不入 DB。
 */
import { Redis } from "ioredis";
import { REDIS_KEYS, type ChatMessage, type KeywordSet, type ReviewStatus } from "@tlc/shared";
import { createRateLimiter } from "@tlc/security";
import { createKickGuard } from "@tlc/moderation";

export const GLOBAL_COOLDOWN_ROOM = "__global__";
export const cooldownSubject = {
  user: (userId: string) => `user:${userId}`,
  ip: (ipHash: string) => `ip:${ipHash}`,
  fp: (fpHash: string) => `fp:${fpHash}`,
} as const;
/** 快篩 flagged 但尚未複查時，重算採用的暫定嚴重度（worker 降級模式同值） */
export const PROVISIONAL_SEVERITY = 60;

export interface MemberRecord {
  userId: string;
  displayName: string;
  /** hashIp 結果，永不回前端/log */
  ipHash: string;
  /** hashFingerprint 結果，永不回前端/log */
  fpHash: string;
  joinedAt: number;
  lastSeenAt: number;
}

export interface RoomKeywordsRecord extends KeywordSet {
  degraded: boolean;
  topic: string;
  description: string;
}

export interface MembersBlob { members: MemberRecord[]; emptySince: number | null }
export interface HardViolationRecord { at: number; kind: string }
export interface MeterPoint { at: number; score: number }

export interface Store {
  readonly kind: "redis" | "memory";
  readonly redis: Redis | null;
  ping(): Promise<boolean>;
  close(): Promise<void>;
  // 訊息滑動視窗
  pushMessage(roomId: string, msg: ChatMessage): Promise<void>;
  listMessages(roomId: string, limit?: number): Promise<ChatMessage[]>;
  updateMessageFlag(roomId: string, messageId: string, patch: { flagged: boolean; reviewStatus: ReviewStatus; severity: number | null }): Promise<ChatMessage | null>;
  replaceMessages(roomId: string, messages: ChatMessage[]): Promise<void>;
  clearRoom(roomId: string): Promise<void>;
  // 成員
  addMember(roomId: string, member: MemberRecord): Promise<void>;
  removeMember(roomId: string, userId: string): Promise<{ remaining: number; emptySince: number | null }>;
  listMembers(roomId: string): Promise<MemberRecord[]>;
  getMember(roomId: string, userId: string): Promise<MemberRecord | null>;
  getEmptySince(roomId: string): Promise<number | null>;
  setEmptySince(roomId: string, at: number | null): Promise<void>;
  // 活躍 / dirty 房
  addActiveRoom(roomId: string): Promise<void>;
  removeActiveRoom(roomId: string): Promise<void>;
  listActiveRooms(): Promise<string[]>;
  markDirty(roomId: string): Promise<void>;
  clearDirty(roomId: string): Promise<void>;
  listDirtyRooms(): Promise<string[]>;
  dirtyCount(): Promise<number>;
  // 關鍵字
  setKeywords(roomId: string, kw: RoomKeywordsRecord): Promise<void>;
  getKeywords(roomId: string): Promise<RoomKeywordsRecord | null>;
  // 儀表歷史 / 硬違規
  appendMeterHistory(roomId: string, userId: string, point: MeterPoint): Promise<MeterPoint[]>;
  getMeterHistory(roomId: string, userId: string): Promise<MeterPoint[]>;
  addHardViolation(roomId: string, userId: string, rec: HardViolationRecord): Promise<HardViolationRecord[]>;
  listHardViolations(roomId: string, userId: string): Promise<HardViolationRecord[]>;
  // 冷卻（moderation kickGuard）/ 限流（security rateLimiter）
  isCoolingDown(roomId: string, subject: string): Promise<{ cooling: boolean; until: number | null }>;
  /** 原子設定冷卻；已在冷卻中回 false（踢人只成功一次） */
  tryKick(roomId: string, subject: string, cooldownSec: number): Promise<boolean>;
  setCooldown(roomId: string, subject: string, cooldownSec: number): Promise<boolean>;
  rateLimit(key: string, limit: number, windowSec: number): Promise<{ allowed: boolean; remaining: number; retryAfterSec: number }>;
  // 複查分散式鎖（embedded 模式用；worker 自帶同形狀）
  tryAcquireReviewLock(roomId: string, ttlMs: number): Promise<boolean>;
  releaseReviewLock(roomId: string): Promise<void>;
}

const MSG_TTL_SEC = 6 * 3600;
const META_TTL_SEC = 24 * 3600;

const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};

/* ---------------- Memory ---------------- */

export class MemoryStore implements Store {
  readonly kind = "memory" as const;
  readonly redis = null;
  private messages = new Map<string, ChatMessage[]>();
  private members = new Map<string, MembersBlob>();
  private keywords = new Map<string, RoomKeywordsRecord>();
  private active = new Set<string>();
  private dirty = new Set<string>();
  private meter = new Map<string, MeterPoint[]>();
  private hv = new Map<string, HardViolationRecord[]>();
  private locks = new Set<string>();
  private kickGuard = createKickGuard(null);
  private rateLimiter = createRateLimiter(null);
  constructor(private reviewWindow = 40) {}

  async ping() { return true; }
  async close() { /* noop */ }

  async pushMessage(roomId: string, msg: ChatMessage) {
    const arr = this.messages.get(roomId) ?? [];
    arr.push(msg);
    this.messages.set(roomId, arr.slice(-this.reviewWindow * 2));
  }
  async listMessages(roomId: string, limit?: number) {
    const arr = this.messages.get(roomId) ?? [];
    return limit ? arr.slice(-limit) : [...arr];
  }
  async updateMessageFlag(roomId: string, messageId: string, patch: { flagged: boolean; reviewStatus: ReviewStatus; severity: number | null }) {
    const arr = this.messages.get(roomId) ?? [];
    const m = arr.find((x) => x.id === messageId);
    if (!m) return null;
    Object.assign(m, patch);
    return { ...m };
  }
  async replaceMessages(roomId: string, messages: ChatMessage[]) {
    this.messages.set(roomId, messages.slice(-this.reviewWindow * 2));
  }
  async clearRoom(roomId: string) {
    this.messages.delete(roomId);
    this.keywords.delete(roomId);
    this.members.delete(roomId);
    this.active.delete(roomId);
    this.dirty.delete(roomId);
    // 冷卻 / 硬違規 / 儀表歷史保留（防換帳號重入）
  }
  private blob(roomId: string): MembersBlob {
    let b = this.members.get(roomId);
    if (!b) { b = { members: [], emptySince: null }; this.members.set(roomId, b); }
    return b;
  }
  async addMember(roomId: string, member: MemberRecord) {
    const b = this.blob(roomId);
    const i = b.members.findIndex((m) => m.userId === member.userId);
    if (i >= 0) b.members[i] = { ...b.members[i], ...member, joinedAt: b.members[i].joinedAt };
    else b.members.push(member);
    b.emptySince = null;
  }
  async removeMember(roomId: string, userId: string) {
    const b = this.blob(roomId);
    b.members = b.members.filter((m) => m.userId !== userId);
    if (b.members.length === 0 && b.emptySince === null) b.emptySince = Date.now();
    return { remaining: b.members.length, emptySince: b.emptySince };
  }
  async listMembers(roomId: string) { return [...(this.members.get(roomId)?.members ?? [])]; }
  async getMember(roomId: string, userId: string) {
    return this.members.get(roomId)?.members.find((m) => m.userId === userId) ?? null;
  }
  async getEmptySince(roomId: string) { return this.members.get(roomId)?.emptySince ?? null; }
  async setEmptySince(roomId: string, at: number | null) { this.blob(roomId).emptySince = at; }
  async addActiveRoom(roomId: string) { this.active.add(roomId); }
  async removeActiveRoom(roomId: string) { this.active.delete(roomId); }
  async listActiveRooms() { return [...this.active]; }
  async markDirty(roomId: string) { this.dirty.add(roomId); }
  async clearDirty(roomId: string) { this.dirty.delete(roomId); }
  async listDirtyRooms() { return [...this.dirty]; }
  async dirtyCount() { return this.dirty.size; }
  async setKeywords(roomId: string, kw: RoomKeywordsRecord) { this.keywords.set(roomId, kw); }
  async getKeywords(roomId: string) { return this.keywords.get(roomId) ?? null; }
  async appendMeterHistory(roomId: string, userId: string, point: MeterPoint) {
    const k = REDIS_KEYS.meterHistory(roomId, userId);
    const arr = [...(this.meter.get(k) ?? []), point].slice(-60);
    this.meter.set(k, arr);
    return arr;
  }
  async getMeterHistory(roomId: string, userId: string) {
    return [...(this.meter.get(REDIS_KEYS.meterHistory(roomId, userId)) ?? [])];
  }
  async addHardViolation(roomId: string, userId: string, rec: HardViolationRecord) {
    const k = REDIS_KEYS.hardViolations(roomId, userId);
    const arr = [...(this.hv.get(k) ?? []), rec].slice(-50);
    this.hv.set(k, arr);
    return arr;
  }
  async listHardViolations(roomId: string, userId: string) {
    return [...(this.hv.get(REDIS_KEYS.hardViolations(roomId, userId)) ?? [])];
  }
  isCoolingDown(roomId: string, subject: string) { return this.kickGuard.isCoolingDown(roomId, subject); }
  tryKick(roomId: string, subject: string, cooldownSec: number) { return this.kickGuard.tryKick(roomId, subject, cooldownSec); }
  async setCooldown(roomId: string, subject: string, cooldownSec: number) {
    return this.kickGuard.tryKick(roomId, subject, cooldownSec);
  }
  rateLimit(key: string, limit: number, windowSec: number) { return this.rateLimiter.check(key, limit, windowSec); }
  async tryAcquireReviewLock(roomId: string) {
    if (this.locks.has(roomId)) return false;
    this.locks.add(roomId);
    return true;
  }
  async releaseReviewLock(roomId: string) { this.locks.delete(roomId); }
}

/* ---------------- Redis ---------------- */

export class RedisStore implements Store {
  readonly kind = "redis" as const;
  readonly redis: Redis;
  private kickGuard: ReturnType<typeof createKickGuard>;
  private rateLimiter: ReturnType<typeof createRateLimiter>;
  constructor(redisUrl: string, private reviewWindow = 40) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 3, enableReadyCheck: true });
    this.kickGuard = createKickGuard(this.redis);
    this.rateLimiter = createRateLimiter(this.redis);
  }

  async ping() { try { return (await this.redis.ping()) === "PONG"; } catch { return false; } }
  async close() { this.redis.disconnect(); }

  async pushMessage(roomId: string, msg: ChatMessage) {
    const key = REDIS_KEYS.roomMessages(roomId);
    const arr = parseJson<ChatMessage[]>(await this.redis.get(key), []);
    arr.push(msg);
    await this.redis.set(key, JSON.stringify(arr.slice(-this.reviewWindow * 2)), "EX", MSG_TTL_SEC);
  }
  async listMessages(roomId: string, limit?: number) {
    const arr = parseJson<ChatMessage[]>(await this.redis.get(REDIS_KEYS.roomMessages(roomId)), []);
    return limit ? arr.slice(-limit) : arr;
  }
  async updateMessageFlag(roomId: string, messageId: string, patch: { flagged: boolean; reviewStatus: ReviewStatus; severity: number | null }) {
    const arr = await this.listMessages(roomId);
    const m = arr.find((x) => x.id === messageId);
    if (!m) return null;
    Object.assign(m, patch);
    await this.replaceMessages(roomId, arr);
    return { ...m };
  }
  async replaceMessages(roomId: string, messages: ChatMessage[]) {
    await this.redis.set(REDIS_KEYS.roomMessages(roomId),
      JSON.stringify(messages.slice(-this.reviewWindow * 2)), "EX", MSG_TTL_SEC);
  }
  async clearRoom(roomId: string) {
    await this.redis.del(
      REDIS_KEYS.roomMessages(roomId), REDIS_KEYS.roomKeywords(roomId), REDIS_KEYS.roomMembers(roomId),
    );
    await this.redis.srem(REDIS_KEYS.roomActive, roomId);
    await this.redis.srem(REDIS_KEYS.roomDirty, roomId);
  }
  private async readBlob(roomId: string): Promise<MembersBlob> {
    return parseJson<MembersBlob>(await this.redis.get(REDIS_KEYS.roomMembers(roomId)), { members: [], emptySince: null });
  }
  private async writeBlob(roomId: string, blob: MembersBlob) {
    await this.redis.set(REDIS_KEYS.roomMembers(roomId), JSON.stringify(blob), "EX", META_TTL_SEC);
  }
  async addMember(roomId: string, member: MemberRecord) {
    const b = await this.readBlob(roomId);
    const i = b.members.findIndex((m) => m.userId === member.userId);
    if (i >= 0) b.members[i] = { ...b.members[i], ...member, joinedAt: b.members[i].joinedAt };
    else b.members.push(member);
    b.emptySince = null;
    await this.writeBlob(roomId, b);
  }
  async removeMember(roomId: string, userId: string) {
    const b = await this.readBlob(roomId);
    b.members = b.members.filter((m) => m.userId !== userId);
    if (b.members.length === 0 && b.emptySince === null) b.emptySince = Date.now();
    await this.writeBlob(roomId, b);
    return { remaining: b.members.length, emptySince: b.emptySince };
  }
  async listMembers(roomId: string) { return (await this.readBlob(roomId)).members; }
  async getMember(roomId: string, userId: string) {
    return (await this.readBlob(roomId)).members.find((m) => m.userId === userId) ?? null;
  }
  async getEmptySince(roomId: string) { return (await this.readBlob(roomId)).emptySince; }
  async setEmptySince(roomId: string, at: number | null) {
    const b = await this.readBlob(roomId);
    b.emptySince = at;
    await this.writeBlob(roomId, b);
  }
  async addActiveRoom(roomId: string) { await this.redis.sadd(REDIS_KEYS.roomActive, roomId); }
  async removeActiveRoom(roomId: string) { await this.redis.srem(REDIS_KEYS.roomActive, roomId); }
  async listActiveRooms() { return this.redis.smembers(REDIS_KEYS.roomActive); }
  async markDirty(roomId: string) { await this.redis.sadd(REDIS_KEYS.roomDirty, roomId); }
  async clearDirty(roomId: string) { await this.redis.srem(REDIS_KEYS.roomDirty, roomId); }
  async listDirtyRooms() { return this.redis.smembers(REDIS_KEYS.roomDirty); }
  async dirtyCount() { return this.redis.scard(REDIS_KEYS.roomDirty); }
  async setKeywords(roomId: string, kw: RoomKeywordsRecord) {
    await this.redis.set(REDIS_KEYS.roomKeywords(roomId), JSON.stringify(kw), "EX", META_TTL_SEC);
  }
  async getKeywords(roomId: string) {
    return parseJson<RoomKeywordsRecord | null>(await this.redis.get(REDIS_KEYS.roomKeywords(roomId)), null);
  }
  async appendMeterHistory(roomId: string, userId: string, point: MeterPoint) {
    const key = REDIS_KEYS.meterHistory(roomId, userId);
    const arr = [...parseJson<MeterPoint[]>(await this.redis.get(key), []), point].slice(-60);
    await this.redis.set(key, JSON.stringify(arr), "EX", META_TTL_SEC);
    return arr;
  }
  async getMeterHistory(roomId: string, userId: string) {
    return parseJson<MeterPoint[]>(await this.redis.get(REDIS_KEYS.meterHistory(roomId, userId)), []);
  }
  async addHardViolation(roomId: string, userId: string, rec: HardViolationRecord) {
    const key = REDIS_KEYS.hardViolations(roomId, userId);
    const arr = [...parseJson<HardViolationRecord[]>(await this.redis.get(key), []), rec].slice(-50);
    await this.redis.set(key, JSON.stringify(arr), "EX", META_TTL_SEC);
    return arr;
  }
  async listHardViolations(roomId: string, userId: string) {
    return parseJson<HardViolationRecord[]>(await this.redis.get(REDIS_KEYS.hardViolations(roomId, userId)), []);
  }
  isCoolingDown(roomId: string, subject: string) { return this.kickGuard.isCoolingDown(roomId, subject); }
  tryKick(roomId: string, subject: string, cooldownSec: number) { return this.kickGuard.tryKick(roomId, subject, cooldownSec); }
  async setCooldown(roomId: string, subject: string, cooldownSec: number) {
    return this.kickGuard.tryKick(roomId, subject, cooldownSec);
  }
  rateLimit(key: string, limit: number, windowSec: number) { return this.rateLimiter.check(key, limit, windowSec); }
  async tryAcquireReviewLock(roomId: string, ttlMs: number) {
    const r = await this.redis.set(REDIS_KEYS.reviewLock(roomId), "1", "PX", ttlMs, "NX");
    return r === "OK";
  }
  async releaseReviewLock(roomId: string) { await this.redis.del(REDIS_KEYS.reviewLock(roomId)); }
}

export function createStore(env: { REDIS_URL?: string; NODE_ENV: string; REVIEW_WINDOW_MESSAGES: number }): Store {
  if (env.REDIS_URL) return new RedisStore(env.REDIS_URL, env.REVIEW_WINDOW_MESSAGES);
  if (env.NODE_ENV === "production") throw new Error("REDIS_URL required in production");
  return new MemoryStore(env.REVIEW_WINDOW_MESSAGES);
}
