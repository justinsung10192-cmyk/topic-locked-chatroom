/**
 * JSON 行 logger + 遞迴脫敏。
 * 鍵名含 ip/password/cookie/token/apikey/authorization/secret/content/text/message
 * 的值一律改 [REDACTED]，永不輸出聊天原文與憑證。
 */

const REDACTED = "[REDACTED]";
const SENSITIVE_SUBSTRINGS = [
  "password",
  "passwd",
  "cookie",
  "token",
  "apikey",
  "authorization",
  "secret",
  "content",
  "text",
  "message",
];

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z]/g, "");
  // ip 採邊界比對，避免 description/ship 等含 ip 子串的鍵被誤遮
  if (normalized === "ip" || normalized.startsWith("ip") || normalized.endsWith("ip")) {
    return true;
  }
  return SENSITIVE_SUBSTRINGS.some((s) => normalized.includes(s));
}

export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: REDACTED };
  if (seen.has(value)) return "[Circular]";
  if (depth > 8) return "[Truncated]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redact(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redact(v, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export type LogLevel = "info" | "warn" | "error" | "debug";

export interface Logger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  debug(msg: string, meta?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  /** 自訂輸出（測試注入）；預設依等級寫 console。 */
  sink?: (line: string, level: LogLevel) => void;
  now?: () => Date;
}

export function createLogger(name: string, opts: LoggerOptions = {}): Logger {
  const write = (level: LogLevel, msg: string, meta?: Record<string, unknown>) => {
    const entry: Record<string, unknown> = {
      ts: (opts.now ? opts.now() : new Date()).toISOString(),
      level,
      logger: name,
      event: msg,
    };
    if (meta) entry.meta = redact(meta);
    const line = JSON.stringify(entry);
    if (opts.sink) {
      opts.sink(line, level);
    } else if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  };
  return {
    info: (msg, meta) => write("info", msg, meta),
    warn: (msg, meta) => write("warn", msg, meta),
    error: (msg, meta) => write("error", msg, meta),
    debug: (msg, meta) => write("debug", msg, meta),
  };
}
