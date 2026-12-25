import { randomUUID } from "node:crypto";

/** 最小 Redis 介面（ioredis 相容），避免強耦合。 */
export interface RedisEvalClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export interface RateLimiter {
  check(key: string, limit: number, windowSec: number): Promise<RateLimitResult>;
}

/**
 * Redis 滑動視窗（ZSET）：KEYS[1]=key，ARGV=nowMs, windowMs, limit, member。
 * 回傳 {allowed(0/1), remaining, retryAfterMs}。原子執行。
 */
export const RATE_LIMIT_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count < limit then
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, window)
  return {1, limit - count - 1, 0}
end
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local retry = 0
if oldest[2] then
  retry = math.max(0, tonumber(oldest[2]) + window - now)
end
redis.call('PEXPIRE', key, window)
return {0, 0, retry}
`.trim();

export interface RateLimiterOptions {
  now?: () => number;
}

/**
 * 滑動視窗限流。有 redis 走 Lua（多實例一致）；
 * null 走 in-memory（僅 dev/test，單程序）。
 */
export function createRateLimiter(
  redis: RedisEvalClient | null,
  opts: RateLimiterOptions = {},
): RateLimiter {
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, number[]>();

  return {
    async check(key, limit, windowSec): Promise<RateLimitResult> {
      if (!Number.isFinite(limit) || limit <= 0) throw new Error("limit must be positive");
      if (!Number.isFinite(windowSec) || windowSec <= 0)
        throw new Error("windowSec must be positive");
      const nowMs = now();
      const windowMs = Math.round(windowSec * 1000);

      if (redis) {
        const member = `${nowMs}-${randomUUID()}`;
        const res = (await redis.eval(
          RATE_LIMIT_LUA,
          1,
          key,
          nowMs,
          windowMs,
          Math.floor(limit),
          member,
        )) as [number, number, number];
        const allowed = Number(res[0]) === 1;
        return {
          allowed,
          remaining: Math.max(0, Number(res[1]) || 0),
          retryAfterSec: allowed ? 0 : Math.max(0, Math.ceil((Number(res[2]) || 0) / 1000)),
        };
      }

      const cutoff = nowMs - windowMs;
      let arr = buckets.get(key);
      if (!arr) {
        arr = [];
        buckets.set(key, arr);
      }
      // 滑動視窗：移除視窗外時間戳（陣列依時間遞增）
      let drop = 0;
      while (drop < arr.length && arr[drop]! <= cutoff) drop++;
      if (drop > 0) arr.splice(0, drop);

      if (arr.length < limit) {
        arr.push(nowMs);
        return { allowed: true, remaining: Math.max(0, Math.floor(limit) - arr.length), retryAfterSec: 0 };
      }
      const oldest = arr[0] ?? nowMs;
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(0, Math.ceil((oldest + windowMs - nowMs) / 1000)),
      };
    },
  };
}
