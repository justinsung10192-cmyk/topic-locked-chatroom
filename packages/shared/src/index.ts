
import { z } from "zod";

export type Visibility = "public" | "private";
export type ReviewStatus = "none" | "pending" | "cleared" | "confirmed_off_topic";

export interface KeywordSet {
  onTopicKeywords: string[];
  offTopicKeywords: string[];
  scopeSummary: string;
}

export interface RoomSummary {
  id: string;
  topic: string;
  description: string;
  visibility: Visibility;
  memberCount: number;
  createdAt: number;
  /** 僅供稽核/限流；前端不得據此給予任何管理權限 */
  createdBy: string;
  degradedKeywords: boolean;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  userId: string;
  displayName: string;
  text: string;
  at: number;
  flagged: boolean;
  reviewStatus: ReviewStatus;
  /** AI 複查嚴重度 0-100，複查前為 null */
  severity: number | null;
}

export interface MeterUpdate {
  roomId: string;
  score: number; // 0-100，>=100 踢人冷卻
  provisional: boolean; // true = 待複查校準
  trend: { at: number; score: number }[];
  lastRecalculatedAt: number;
}

export type HardViolationKind = "url" | "short_url" | "ip_address" | "contact" | "phone" | "email" | "solicitation";
export interface HardViolation { kind: HardViolationKind; score: number; reason: string }

export interface ScreenResult {
  suspectedOffTopic: boolean;
  matchedOnTopic: string[];
  matchedOffTopic: string[];
  provisionalSeverity: number; // 0-100
}

export interface ReviewedMessage {
  id: string;
  userId: string;
  at: number;
  severity: number | null; // null = 尚未複查
  verdict: "on_topic" | "off_topic" | "pending";
}

export interface ScoreBreakdown {
  score: number;
  baseFromMessages: number;
  hardViolationPenalty: number;
  onTopicStreakBonus: number;
  decayFactor: number;
  shouldKick: boolean;
}

export const LIMITS = {
  topicMin: 2, topicMax: 60,
  descriptionMax: 500,
  messageMax: 500,
  displayNameMax: 30,
  roomPasswordMin: 6, roomPasswordMax: 72,
  inviteCodeMax: 64,
  keywordMaxCount: 40, keywordMaxLen: 24,
  scopeSummaryMax: 400,
  jsonBodyBytes: 32 * 1024,
  socketPayloadBytes: 16 * 1024,
} as const;

export const EVENTS = {
  joinRoom: "room:join",
  leaveRoom: "room:leave",
  sendMessage: "message:send",
  messageNew: "message:new",
  messageUpdated: "message:updated",
  messageBlocked: "message:blocked",
  meterUpdate: "meter:update",
  roomMembers: "room:members",
  kicked: "room:kicked",
  roomClosed: "room:closed",
  error: "app:error",
} as const;

export const ERROR_CODES = {
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  RATE_LIMITED: "RATE_LIMITED",
  COOLDOWN: "COOLDOWN",
  HARD_VIOLATION: "HARD_VIOLATION",
  TURNSTILE_FAILED: "TURNSTILE_FAILED",
  VALIDATION: "VALIDATION",
  ROOM_FULL: "ROOM_FULL",
  CHALLENGE_REQUIRED: "CHALLENGE_REQUIRED",
  EMAIL_LOGIN_DISABLED: "email_login_disabled",
} as const;

/** Redis key 命名空間：所有 key 必須經此產生，禁止使用者輸入直接拼接未驗證段 */
const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
export const REDIS_KEYS = {
  roomMessages: (roomId: string) => `tlc:room:${safe(roomId)}:messages`,
  roomKeywords: (roomId: string) => `tlc:room:${safe(roomId)}:keywords`,
  roomMembers: (roomId: string) => `tlc:room:${safe(roomId)}:members`,
  roomActive: "tlc:rooms:active",
  roomDirty: "tlc:rooms:dirty",
  cooldown: (roomId: string, subject: string) => `tlc:cooldown:${safe(roomId)}:${safe(subject)}`,
  rateLimit: (bucket: string, subject: string) => `tlc:rl:${safe(bucket)}:${safe(subject)}`,
  risk: (subject: string) => `tlc:risk:${safe(subject)}`,
  keywordCache: (hash: string) => `tlc:kwcache:${safe(hash)}`,
  reviewLock: (roomId: string) => `tlc:lock:review:${safe(roomId)}`,
  workerEvents: "tlc:worker-events",
  meterHistory: (roomId: string, userId: string) => `tlc:meter:${safe(roomId)}:${safe(userId)}`,
  hardViolations: (roomId: string, userId: string) => `tlc:hv:${safe(roomId)}:${safe(userId)}`,
} as const;

/** 私有儀表頻道：僅本人 socket 可加入 */
export const meterChannel = (userId: string, roomId: string) => `user:${safe(userId)}:meter:${safe(roomId)}`;
export const roomChannel = (roomId: string) => `room:${safe(roomId)}`;

const noControl = (s: string) => !/[\u0000-\u001F\u007F]/.test(s);

export const createRoomInput = z.object({
  topic: z.string().trim().min(LIMITS.topicMin).max(LIMITS.topicMax).refine(noControl),
  description: z.string().trim().max(LIMITS.descriptionMax).refine(noControl).default(""),
  visibility: z.enum(["public", "private"]),
  password: z.string().min(LIMITS.roomPasswordMin).max(LIMITS.roomPasswordMax).optional(),
  turnstileToken: z.string().max(4096).optional(),
}).strict();
export type CreateRoomInput = z.infer<typeof createRoomInput>;

export const joinRoomInput = z.object({
  inviteCode: z.string().max(LIMITS.inviteCodeMax).optional(),
  password: z.string().max(LIMITS.roomPasswordMax).optional(),
  turnstileToken: z.string().max(4096).optional(),
}).strict();
export type JoinRoomInput = z.infer<typeof joinRoomInput>;

export const sendMessageInput = z.object({
  roomId: z.string().min(1).max(128),
  text: z.string().min(1).max(LIMITS.messageMax),
}).strict();

export const emailAuthInput = z.object({
  email: z.string().email().max(254),
  turnstileToken: z.string().max(4096).optional(),
}).strict();

export const keywordSetSchema = z.object({
  onTopicKeywords: z.array(z.string().trim().min(1).max(LIMITS.keywordMaxLen)).min(1).max(LIMITS.keywordMaxCount),
  offTopicKeywords: z.array(z.string().trim().min(1).max(LIMITS.keywordMaxLen)).max(LIMITS.keywordMaxCount),
  scopeSummary: z.string().trim().min(1).max(LIMITS.scopeSummaryMax),
}).strict();

const boolFromString = z.union([z.boolean(), z.enum(["true", "false"])]).transform((v) => v === true || v === "true");

export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WEB_ORIGIN: z.string().url().default("http://localhost:3000"),
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),
  SESSION_SECRET: z.string().min(32),
  IP_HMAC_SECRET: z.string().min(32),
  TRUSTED_PROXIES: z.string().default(""),
  AI_BASE_URL: z.string().url().default("https://api.deepseek.com"),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().default("deepseek-flash"),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  AI_MAX_CONCURRENCY: z.coerce.number().int().positive().default(4),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().url().optional(),
  TURNSTILE_SECRET_KEY: z.string().optional(),
  SMTP_URL: z.string().optional(),
  /** 寄信服務：webhook=SMTP_URL https webhook（相容舊設定）；brevo/resend=官方 https API + MAIL_API_KEY */
  MAIL_PROVIDER: z.enum(["webhook", "brevo", "resend"]).default("webhook"),
  MAIL_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().default("no-reply@example.com"),
  COOLDOWN_MINUTES: z.coerce.number().positive().default(30),
  REVIEW_INTERVAL_MS: z.coerce.number().int().positive().default(30000),
  REVIEW_WINDOW_MESSAGES: z.coerce.number().int().min(5).max(100).default(40),
  ROOM_IDLE_CLOSE_SEC: z.coerce.number().int().positive().default(45),
  MAX_ROOM_MEMBERS: z.coerce.number().int().positive().default(50),
  MAX_ACTIVE_ROOMS: z.coerce.number().int().positive().default(200),
  ALLOW_DEV_MOCKS: boolFromString.default(false),
  WORKER_EMBEDDED: boolFromString.default(false),
  /**
   * Session/OAuth cookie 的 SameSite。預設 lax（同站或同網域子網域部署，規格原定 Lax/Strict）。
   * web 與 api 不同站（例如 vercel.app + onrender.com）時必須設 none，
   * 否則瀏覽器不會在跨站 fetch/WebSocket 送出 cookie；none 時強制 Secure（見 authCookieOptions）。
   * CSRF 防護不依賴 SameSite：非 GET 請求一律驗 Origin 白名單（apps/api onRequest hook）。
   */
  COOKIE_SAME_SITE: z.enum(["lax", "strict", "none"]).default("lax"),
});
export type Env = z.infer<typeof envSchema>;

/**
 * 所有 auth cookie（session、OAuth state，含清除時）共用的屬性，確保設定/清除一致。
 * Secure：production 一律開；SameSite=None 時不論環境強制開（瀏覽器要求 None 必須搭 Secure）。
 */
export function authCookieOptions(env: Env): {
  httpOnly: true; secure: boolean; sameSite: Env["COOKIE_SAME_SITE"]; path: "/";
} {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production" || env.COOKIE_SAME_SITE === "none",
    sameSite: env.COOKIE_SAME_SITE,
    path: "/",
  };
}

export const devMocksAllowed = (env: Env) => env.NODE_ENV === "development" && env.ALLOW_DEV_MOCKS;

/** 寄信是否已完整設定（可實際寄出 Magic Link）。 */
export function mailConfigured(env: Env): boolean {
  if (!env.MAIL_FROM.trim()) return false;
  if (env.MAIL_PROVIDER === "brevo" || env.MAIL_PROVIDER === "resend") return Boolean(env.MAIL_API_KEY?.trim());
  return Boolean(env.SMTP_URL?.startsWith("https://"));
}

/** Email 登入是否可用：寄信已設定，或 development mock（回 devLink 供本機測試）。 */
export const emailLoginEnabled = (env: Env) => mailConfigured(env) || devMocksAllowed(env);

/**
 * 啟動驗證：production 缺必要密鑰/基礎設施直接 fail-fast；
 * mock 僅 development 且 ALLOW_DEV_MOCKS=true。
 * 寄信為選配：完全未設定時允許啟動（僅 Google 登入，Email 登入端點回 503）；
 * 但只要設定了任一寄信變數（MAIL_PROVIDER 非預設、MAIL_API_KEY、SMTP_URL、
 * 或非預設值的 MAIL_FROM），就必須整組齊全且合法，半套設定 fail-fast，
 * 避免「以為有寄信、實際寄不出」的假象。
 */
export function parseEnv(source: Record<string, string | undefined> = process.env): Env {
  const env = envSchema.parse(source);
  if (env.NODE_ENV === "production") {
    const missing: string[] = [];
    if (!env.DATABASE_URL) missing.push("DATABASE_URL");
    if (!env.REDIS_URL) missing.push("REDIS_URL");
    if (!env.AI_API_KEY) missing.push("AI_API_KEY");
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) missing.push("GOOGLE_CLIENT_ID/SECRET");
    if (!env.TURNSTILE_SECRET_KEY) missing.push("TURNSTILE_SECRET_KEY");
    const set = (v: string | undefined) => Boolean(v?.trim());
    const mailTouched = (set(source.MAIL_PROVIDER) && source.MAIL_PROVIDER !== "webhook")
      || set(source.MAIL_API_KEY) || set(source.SMTP_URL)
      || (set(source.MAIL_FROM) && source.MAIL_FROM !== "no-reply@example.com");
    if (mailTouched && !mailConfigured(env)) {
      missing.push("mail config incomplete: MAIL_PROVIDER(brevo|resend)+MAIL_API_KEY+MAIL_FROM or SMTP_URL(https webhook)+MAIL_FROM");
    }
    if (env.ALLOW_DEV_MOCKS) missing.push("ALLOW_DEV_MOCKS must be false in production");
    if (missing.length) throw new Error(`Production env missing/invalid: ${missing.join(", ")}`);
  }
  return env;
}
