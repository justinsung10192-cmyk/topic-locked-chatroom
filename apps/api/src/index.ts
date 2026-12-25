import { parseEnv } from "@tlc/shared";
import { createLogger } from "@tlc/security";
import { buildApp } from "./app.js";

export { buildApp, type BuildAppOptions, type BuiltApp } from "./app.js";

const log = createLogger("api");

async function main() {
  const env = parseEnv();
  const app = await buildApp();
  await app.fastify.listen({ port: env.PORT, host: "0.0.0.0" });
  log.info("api listening", { port: env.PORT, nodeEnv: env.NODE_ENV });

  const shutdown = async (signal: string) => {
    log.info("shutting down", { signal });
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

// 僅直接執行時 listen；被 import（測試）時不啟動
const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  main().catch((e) => {
    log.error("api failed to start", { err: String(e) });
    process.exit(1);
  });
}
