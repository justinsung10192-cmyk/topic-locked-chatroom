/**
 * DB 抽象：pg（參數化查詢）與 Memory（dev/test）。
 * 只存使用者/房間 meta/稽核摘要/magic token 雜湊；聊天原文絕不入庫。
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Visibility } from "@tlc/shared";

export interface UserRecord {
  id: string;
  email: string;
  googleId: string | null;
  displayName: string;
  createdAt: number;
}

export interface RoomRecord {
  id: string;
  topic: string;
  description: string;
  visibility: Visibility;
  createdBy: string;
  createdAt: number;
  status: "active" | "closed";
  inviteCodeHash: string | null;
  passwordHash: string | null;
  degradedKeywords: boolean;
}

export interface AuditRecord {
  type: string;
  actorId: string | null;
  roomId: string | null;
  /** 摘要，禁止放入聊天原文/密碼/token */
  summary: string;
  at: number;
}

export interface Db {
  readonly kind: "pg" | "memory";
  init(): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
  users: {
    create(input: { email: string; googleId?: string | null; displayName: string }): Promise<UserRecord>;
    findByEmail(email: string): Promise<UserRecord | null>;
    findByGoogleId(googleId: string): Promise<UserRecord | null>;
    findById(id: string): Promise<UserRecord | null>;
  };
  rooms: {
    create(input: Omit<RoomRecord, "status">): Promise<RoomRecord>;
    find(id: string): Promise<RoomRecord | null>;
    listPublic(limit?: number): Promise<RoomRecord[]>;
    updateStatus(id: string, status: "active" | "closed"): Promise<void>;
    countActive(): Promise<number>;
    countActiveByCreator(userId: string): Promise<number>;
  };
  audit: { insert(rec: AuditRecord): Promise<void> };
  magicTokens: {
    create(input: { email: string; tokenHash: string; expiresAt: number }): Promise<void>;
    /** 原子消費：未過期且未用過才回 email 並標記已用 */
    consume(tokenHash: string, now: number): Promise<{ email: string } | null>;
  };
}

/* ---------------- Memory ---------------- */

export class MemoryDb implements Db {
  readonly kind = "memory" as const;
  private usersById = new Map<string, UserRecord>();
  private roomsById = new Map<string, RoomRecord>();
  private tokens = new Map<string, { email: string; expiresAt: number; usedAt: number | null }>();
  readonly auditLog: AuditRecord[] = [];

  async init() { /* noop */ }
  async ping() { return true; }
  async close() { /* noop */ }

  users = {
    create: async (input: { email: string; googleId?: string | null; displayName: string }): Promise<UserRecord> => {
      const u: UserRecord = {
        id: randomUUID(), email: input.email.toLowerCase(),
        googleId: input.googleId ?? null, displayName: input.displayName, createdAt: Date.now(),
      };
      this.usersById.set(u.id, u);
      return { ...u };
    },
    findByEmail: async (email: string) => {
      const u = [...this.usersById.values()].find((x) => x.email === email.toLowerCase());
      return u ? { ...u } : null;
    },
    findByGoogleId: async (googleId: string) => {
      const u = [...this.usersById.values()].find((x) => x.googleId === googleId);
      return u ? { ...u } : null;
    },
    findById: async (id: string) => {
      const u = this.usersById.get(id);
      return u ? { ...u } : null;
    },
  };

  rooms = {
    create: async (input: Omit<RoomRecord, "status">): Promise<RoomRecord> => {
      const r: RoomRecord = { ...input, status: "active" };
      this.roomsById.set(r.id, r);
      return { ...r };
    },
    find: async (id: string) => {
      const r = this.roomsById.get(id);
      return r ? { ...r } : null;
    },
    listPublic: async (limit = 100) => [...this.roomsById.values()]
      .filter((r) => r.visibility === "public" && r.status === "active")
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map((r) => ({ ...r })),
    updateStatus: async (id: string, status: "active" | "closed") => {
      const r = this.roomsById.get(id);
      if (r) r.status = status;
    },
    countActive: async () => [...this.roomsById.values()].filter((r) => r.status === "active").length,
    countActiveByCreator: async (userId: string) =>
      [...this.roomsById.values()].filter((r) => r.status === "active" && r.createdBy === userId).length,
  };

  audit = {
    insert: async (rec: AuditRecord) => { this.auditLog.push(rec); },
  };

  magicTokens = {
    create: async (input: { email: string; tokenHash: string; expiresAt: number }) => {
      this.tokens.set(input.tokenHash, { email: input.email.toLowerCase(), expiresAt: input.expiresAt, usedAt: null });
    },
    consume: async (tokenHash: string, now: number) => {
      const t = this.tokens.get(tokenHash);
      if (!t || t.usedAt !== null || t.expiresAt < now) return null;
      t.usedAt = now;
      return { email: t.email };
    },
  };
}

/* ---------------- Postgres ---------------- */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  google_id TEXT UNIQUE,
  display_name TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL CHECK (visibility IN ('public','private')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  invite_code_hash TEXT,
  password_hash TEXT,
  degraded_keywords BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS rooms_public_idx ON rooms (visibility, status, created_at DESC);
CREATE TABLE IF NOT EXISTS audit_events (
  id BIGSERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  actor_id TEXT,
  room_id TEXT,
  summary TEXT NOT NULL,
  at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS magic_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);
`;

interface UserRow { id: string; email: string; google_id: string | null; display_name: string; created_at: string }
interface RoomRow {
  id: string; topic: string; description: string; visibility: Visibility; created_by: string;
  created_at: string; status: "active" | "closed"; invite_code_hash: string | null;
  password_hash: string | null; degraded_keywords: boolean;
}
const toUser = (r: UserRow): UserRecord => ({
  id: r.id, email: r.email, googleId: r.google_id, displayName: r.display_name, createdAt: Number(r.created_at),
});
const toRoom = (r: RoomRow): RoomRecord => ({
  id: r.id, topic: r.topic, description: r.description, visibility: r.visibility,
  createdBy: r.created_by, createdAt: Number(r.created_at), status: r.status,
  inviteCodeHash: r.invite_code_hash, passwordHash: r.password_hash, degradedKeywords: r.degraded_keywords,
});

export class PgDb implements Db {
  readonly kind = "pg" as const;
  private pool: pg.Pool;
  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  }
  async init() { await this.pool.query(SCHEMA_SQL); }
  async ping() { try { await this.pool.query("SELECT 1"); return true; } catch { return false; } }
  async close() { await this.pool.end(); }

  users = {
    create: async (input: { email: string; googleId?: string | null; displayName: string }): Promise<UserRecord> => {
      const id = randomUUID();
      const now = Date.now();
      const { rows } = await this.pool.query<UserRow>(
        `INSERT INTO users (id, email, google_id, display_name, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [id, input.email.toLowerCase(), input.googleId ?? null, input.displayName, now],
      );
      return toUser(rows[0]);
    },
    findByEmail: async (email: string) => {
      const { rows } = await this.pool.query<UserRow>(`SELECT * FROM users WHERE email=$1`, [email.toLowerCase()]);
      return rows[0] ? toUser(rows[0]) : null;
    },
    findByGoogleId: async (googleId: string) => {
      const { rows } = await this.pool.query<UserRow>(`SELECT * FROM users WHERE google_id=$1`, [googleId]);
      return rows[0] ? toUser(rows[0]) : null;
    },
    findById: async (id: string) => {
      const { rows } = await this.pool.query<UserRow>(`SELECT * FROM users WHERE id=$1`, [id]);
      return rows[0] ? toUser(rows[0]) : null;
    },
  };

  rooms = {
    create: async (input: Omit<RoomRecord, "status">): Promise<RoomRecord> => {
      const { rows } = await this.pool.query<RoomRow>(
        `INSERT INTO rooms (id,topic,description,visibility,created_by,created_at,status,invite_code_hash,password_hash,degraded_keywords)
         VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,$9) RETURNING *`,
        [input.id, input.topic, input.description, input.visibility, input.createdBy, input.createdAt,
         input.inviteCodeHash, input.passwordHash, input.degradedKeywords],
      );
      return toRoom(rows[0]);
    },
    find: async (id: string) => {
      const { rows } = await this.pool.query<RoomRow>(`SELECT * FROM rooms WHERE id=$1`, [id]);
      return rows[0] ? toRoom(rows[0]) : null;
    },
    listPublic: async (limit = 100) => {
      const { rows } = await this.pool.query<RoomRow>(
        `SELECT * FROM rooms WHERE visibility='public' AND status='active' ORDER BY created_at DESC LIMIT $1`, [limit]);
      return rows.map(toRoom);
    },
    updateStatus: async (id: string, status: "active" | "closed") => {
      await this.pool.query(`UPDATE rooms SET status=$2 WHERE id=$1`, [id, status]);
    },
    countActive: async () => {
      const { rows } = await this.pool.query<{ n: string }>(`SELECT count(*) AS n FROM rooms WHERE status='active'`);
      return Number(rows[0].n);
    },
    countActiveByCreator: async (userId: string) => {
      const { rows } = await this.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM rooms WHERE status='active' AND created_by=$1`, [userId]);
      return Number(rows[0].n);
    },
  };

  audit = {
    insert: async (rec: AuditRecord) => {
      await this.pool.query(
        `INSERT INTO audit_events (type, actor_id, room_id, summary, at) VALUES ($1,$2,$3,$4,$5)`,
        [rec.type, rec.actorId, rec.roomId, rec.summary.slice(0, 500), rec.at]);
    },
  };

  magicTokens = {
    create: async (input: { email: string; tokenHash: string; expiresAt: number }) => {
      await this.pool.query(
        `INSERT INTO magic_tokens (token_hash, email, expires_at) VALUES ($1,$2,$3)
         ON CONFLICT (token_hash) DO UPDATE SET email=EXCLUDED.email, expires_at=EXCLUDED.expires_at, used_at=NULL`,
        [input.tokenHash, input.email.toLowerCase(), input.expiresAt]);
    },
    consume: async (tokenHash: string, now: number) => {
      const { rows } = await this.pool.query<{ email: string }>(
        `UPDATE magic_tokens SET used_at=$2 WHERE token_hash=$1 AND used_at IS NULL AND expires_at>=$2 RETURNING email`,
        [tokenHash, now]);
      return rows[0] ? { email: rows[0].email } : null;
    },
  };
}

export function createDb(env: { DATABASE_URL?: string; NODE_ENV: string }): Db {
  if (env.DATABASE_URL) return new PgDb(env.DATABASE_URL);
  if (env.NODE_ENV === "production") throw new Error("DATABASE_URL required in production");
  return new MemoryDb();
}
