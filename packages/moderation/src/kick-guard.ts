import { REDIS_KEYS } from "@tlc/shared";

/** 最小 Redis 介面（ioredis 相容），避免強耦合。 */
export interface RedisEvalClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * 原子踢人：SET NX PX，成功（回 1）才代表本次取得踢人權並寫入冷卻；
 * 已在冷卻回 0。KEYS[1]=冷卻 key，ARGV=untilMs, cooldownMs。
 */
export const KICK_LUA = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
return 0
`.trim();

export const COOLDOWN_CHECK_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then
  return {0, 0}
end
local ttl = redis.call('PTTL', KEYS[1])
return {1, ttl}
`.trim();

export const SET_COOLDOWN_LUA = `
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`.trim();

export interface KickGuard {
  /**
   * 原子嘗試踢人並設定冷卻；併發下僅一次回 true。
   * subject 可為 userId 或 "user:<id>" / "ip:<hash>" / "fp:<hash>" 前綴字串。
   */
  tryKick(roomId: string, subject: string, cooldownSec: number): Promise<boolean>;
  isCoolingDown(
    roomId: string,
    subject: string,
  ): Promise<{ cooling: boolean; until: number | null }>;
  setCooldown(roomId: string, subject: string, cooldownSec: number): Promise<void>;
}

export interface KickGuardOptions {
  now?: () => number;
}

export function createKickGuard(
  redis: RedisEvalClient | null,
  opts: KickGuardOptions = {},
): KickGuard {
  const now = opts.now ?? Date.now;
  const cooldowns = new Map<string, number>(); // key -> until ms

  const keyOf = (roomId: string, subject: string) => REDIS_KEYS.cooldown(roomId, subject);

  return {
    async tryKick(roomId, subject, cooldownSec) {
      if (!Number.isFinite(cooldownSec) || cooldownSec <= 0)
        throw new Error("cooldownSec must be positive");
      const key = keyOf(roomId, subject);
      const nowMs = now();
      const until = nowMs + Math.round(cooldownSec * 1000);
      if (redis) {
        const res = await redis.eval(KICK_LUA, 1, key, until, Math.round(cooldownSec * 1000));
        return Number(res) === 1;
      }
      // in-memory：檢查與寫入在同一同步區段完成（無 await 介入），保證原子
      const existing = cooldowns.get(key);
      if (existing !== undefined && existing > nowMs) return false;
      cooldowns.set(key, until);
      return true;
    },

    async isCoolingDown(roomId, subject) {
      const key = keyOf(roomId, subject);
      const nowMs = now();
      if (redis) {
        const res = (await redis.eval(COOLDOWN_CHECK_LUA, 1, key)) as [number, number];
        if (Number(res[0]) !== 1) return { cooling: false, until: null };
        const ttl = Number(res[1]);
        return { cooling: true, until: ttl > 0 ? nowMs + ttl : null };
      }
      const until = cooldowns.get(key);
      if (until === undefined || until <= nowMs) {
        cooldowns.delete(key);
        return { cooling: false, until: null };
      }
      return { cooling: true, until };
    },

    async setCooldown(roomId, subject, cooldownSec) {
      if (!Number.isFinite(cooldownSec) || cooldownSec <= 0)
        throw new Error("cooldownSec must be positive");
      const key = keyOf(roomId, subject);
      const until = now() + Math.round(cooldownSec * 1000);
      if (redis) {
        await redis.eval(SET_COOLDOWN_LUA, 1, key, until, Math.round(cooldownSec * 1000));
        return;
      }
      cooldowns.set(key, until);
    },
  };
}
