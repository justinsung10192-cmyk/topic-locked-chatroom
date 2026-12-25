import { parseEnv, REDIS_KEYS } from "@tlc/shared";
import { createLogger } from "@tlc/security";
import { createOpenAICompatibleProvider, type LLMProvider } from "@tlc/ai-adapter";
import { createWorkerStore } from "./store.js";
import { runReviewCycle, type WorkerEvent } from "./cycle.js";
import { WorkerPgDb } from "./db.js";

export { runReviewCycle, type CycleDeps, type CycleSummary, type WorkerEvent } from "./cycle.js";
export { MemoryWorkerStore, RedisWorkerStore, createWorkerStore, type WorkerStore } from "./store.js";

const log = createLogger("worker");

async function main() {
  const env = parseEnv();
  const store = createWorkerStore(env);
  const db = env.DATABASE_URL ? new WorkerPgDb(env.DATABASE_URL) : undefined;
  const provider: LLMProvider | null = env.AI_API_KEY
    ? createOpenAICompatibleProvider({
        baseUrl: env.AI_BASE_URL, apiKey: env.AI_API_KEY, model: env.AI_MODEL,
        timeoutMs: env.AI_TIMEOUT_MS, maxConcurrency: env.AI_MAX_CONCURRENCY,
      })
    : null;
  if (!provider) log.warn("AI_API_KEY not set: review runs in degraded (screening-only) mode");

  const publish = async (event: WorkerEvent) => {
    if (store.redis) await store.redis.publish(REDIS_KEYS.workerEvents, JSON.stringify(event));
    else log.debug("worker event (no redis, dropped)", { type: event.type });
  };

  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const summary = await runReviewCycle({
        store, db, provider, publish,
        config: {
          reviewWindowMessages: env.REVIEW_WINDOW_MESSAGES,
          cooldownSec: Math.round(env.COOLDOWN_MINUTES * 60),
          roomIdleCloseSec: env.ROOM_IDLE_CLOSE_SEC,
        },
      });
      if (summary.roomsReviewed > 0 || summary.kicked.length > 0 || summary.closedRooms.length > 0) {
        log.info("review cycle done", {
          reviewed: summary.roomsReviewed, kicked: summary.kicked.length,
          closed: summary.closedRooms.length, degraded: summary.degradedRooms.length,
        });
      }
    } catch (e) {
      log.error("review cycle failed", { err: String(e) });
    } finally {
      running = false;
    }
  };

  log.info("worker started", { intervalMs: env.REVIEW_INTERVAL_MS, store: store.kind });
  await tick();
  const timer = setInterval(() => void tick(), env.REVIEW_INTERVAL_MS);

  const shutdown = async (signal: string) => {
    if (stopped) return;
    stopped = true;
    log.info("worker shutting down", { signal });
    clearInterval(timer);
    await store.close();
    await db?.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  main().catch((e) => {
    log.error("worker failed to start", { err: String(e) });
    process.exit(1);
  });
}
