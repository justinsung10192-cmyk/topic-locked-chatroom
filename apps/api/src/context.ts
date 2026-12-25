import type { FastifyRequest } from "fastify";
import type { Env, ChatMessage, MeterUpdate } from "@tlc/shared";
import type { LLMProvider } from "@tlc/ai-adapter";
import type { Store } from "./store.js";
import type { Db, UserRecord } from "./db.js";

export interface Metrics {
  startedAt: number;
  messagesTotal: number;
  hardViolationsBlocked: number;
  aiCalls: number;
  aiFailures: number;
}

/** worker -> api 事件（Redis Pub/Sub REDIS_KEYS.workerEvents，JSON） */
export type WorkerEvent =
  | { type: "message:updated"; roomId: string; message: ChatMessage }
  | { type: "meter:update"; roomId: string; userId: string; meter: MeterUpdate }
  | { type: "kicked"; roomId: string; userId: string; until: number }
  | { type: "room:closed"; roomId: string }
  | { type: "review:stats"; aiCalls: number; aiFailures: number; degraded?: boolean };

export interface AppContext {
  env: Env;
  store: Store;
  db: Db;
  provider: LLMProvider | null;
  now: () => number;
  metrics: Metrics;
  /** (token, ip?) => boolean；development 未設 secret 時 mock 通過 */
  verifyTurnstile: (token: string | undefined, ip?: string) => Promise<boolean>;
  clientIp: (req: FastifyRequest) => string;
  /** 只回雜湊；原始 IP 永不落 log/回前端 */
  ipHashOf: (req: FastifyRequest) => string;
  /** socket 握手用：headers + remoteAddress -> ipHash（與 REST 同一正規化） */
  ipHashFrom: (headers: Record<string, string | string[] | undefined>, remoteAddress: string) => string;
  fpHashOf: (rawFingerprint: string | undefined) => string;
  sessionUser: (req: FastifyRequest) => Promise<UserRecord | null>;
  /** 成員加入時取消待關房排程 */
  onMemberJoined: (roomId: string) => void;
  /** 全員離開時排程閒置關房 */
  onRoomEmpty: (roomId: string) => void;
  closeRoomNow: (roomId: string) => Promise<void>;
  handleWorkerEvent: (event: WorkerEvent) => Promise<void>;
}

export const apiError = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message, ...extra },
});
