import type { RoomSummary } from "@tlc/shared";
import { getFingerprintHash } from "./fingerprint";

export const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/$/, "");

export interface MeUser {
  id: string;
  displayName: string;
  email?: string;
}

export class ApiError extends Error {
  status: number;
  code: string | null;
  /** 冷卻結束時間（epoch 毫秒），若後端有提供 */
  until: number | null;
  constructor(status: number, message: string, code: string | null = null, until: number | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.until = until;
  }
}

/** 網路層失敗（API 未啟動 / 連不上）以 status 0 表示。 */
export const isNetworkError = (e: unknown): boolean => e instanceof ApiError && e.status === 0;

type Json = Record<string, unknown>;

function asRecord(v: unknown): Json {
  return v !== null && typeof v === "object" ? (v as Json) : {};
}

function pickUntil(body: Json): number | null {
  const err = asRecord(body.error);
  for (const v of [body.until, body.cooldownUntil, err.until, err.cooldownUntil]) {
    if (typeof v === "number" && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
    if (typeof v === "string") {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
      const t = Date.parse(v);
      if (!Number.isNaN(t)) return t;
    }
  }
  return null;
}

interface FetchOptions {
  method?: string;
  body?: unknown;
  /** 附上裝置特徵雜湊標頭（join / 建房等風險判斷點）；不放 body，避免 strict schema 拒絕 */
  fingerprint?: boolean;
}

export async function apiFetch<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.fingerprint) {
    const fp = await getFingerprintHash();
    if (fp) headers["x-fingerprint-hash"] = fp;
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: opts.method ?? "GET",
      credentials: "include",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, "無法連線到伺服器");
  }

  const text = await res.text().catch(() => "");
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const body = asRecord(parsed);
    const err = asRecord(body.error);
    const code =
      (typeof err.code === "string" && err.code) ||
      (typeof body.code === "string" && body.code) ||
      null;
    const message =
      (typeof err.message === "string" && err.message) ||
      (typeof body.message === "string" && body.message) ||
      `請求失敗（${res.status}）`;
    throw new ApiError(res.status, message, code, pickUntil(body));
  }

  return parsed as T;
}

/* ---------- 正規化（容忍後端回傳外層包裝差異） ---------- */

export function normalizeUser(raw: unknown): MeUser | null {
  const body = asRecord(raw);
  const u = asRecord(body.user ?? body.me ?? body);
  if (typeof u.id !== "string" || !u.id) return null;
  return {
    id: u.id,
    displayName:
      (typeof u.displayName === "string" && u.displayName) ||
      (typeof u.name === "string" && u.name) ||
      "使用者",
    email: typeof u.email === "string" ? u.email : undefined,
  };
}

export function normalizeRooms(raw: unknown): RoomSummary[] {
  const list = Array.isArray(raw) ? raw : asRecord(raw).rooms;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (r): r is RoomSummary =>
      r !== null && typeof r === "object" && typeof (r as Json).id === "string",
  );
}

export function normalizeRoom(raw: unknown): RoomSummary | null {
  const body = asRecord(raw);
  const r = asRecord(body.room ?? body);
  return typeof r.id === "string" ? (r as unknown as RoomSummary) : null;
}

/* ---------- API 呼叫 ---------- */

/** 未登入回 null（401 不視為錯誤）；網路失敗拋 ApiError(0)。 */
export async function getMe(): Promise<MeUser | null> {
  try {
    return normalizeUser(await apiFetch<unknown>("/api/me"));
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

export async function listRooms(): Promise<RoomSummary[]> {
  return normalizeRooms(await apiFetch<unknown>("/api/rooms"));
}

export async function getRoom(id: string): Promise<RoomSummary | null> {
  return normalizeRoom(await apiFetch<unknown>(`/api/rooms/${encodeURIComponent(id)}`));
}

export interface CreateRoomResult {
  room: RoomSummary;
  inviteCode: string | null;
}

export async function createRoom(input: {
  topic: string;
  description: string;
  visibility: "public" | "private";
  password?: string;
  turnstileToken?: string;
}): Promise<CreateRoomResult> {
  const raw = await apiFetch<unknown>("/api/rooms", { method: "POST", body: input, fingerprint: true });
  const body = asRecord(raw);
  const room = normalizeRoom(raw);
  if (!room) throw new ApiError(500, "伺服器回傳格式異常");
  const inviteCode =
    (typeof body.inviteCode === "string" && body.inviteCode) ||
    (typeof asRecord(body.room).inviteCode === "string" &&
      (asRecord(body.room).inviteCode as string)) ||
    null;
  return { room, inviteCode };
}

export async function joinRoom(
  id: string,
  input: { inviteCode?: string; password?: string; turnstileToken?: string },
): Promise<void> {
  await apiFetch<unknown>(`/api/rooms/${encodeURIComponent(id)}/join`, {
    method: "POST",
    body: input,
    fingerprint: true,
  });
}

export interface EmailLinkResult {
  devLink: string | null;
}

/** 登入方式狀態：寄信未設定時後端回 emailLoginEnabled=false，前端隱藏 Email 表單。 */
export async function getAuthMethods(): Promise<{ emailLoginEnabled: boolean }> {
  const raw = await apiFetch<unknown>("/api/auth/methods");
  return { emailLoginEnabled: asRecord(raw).emailLoginEnabled === true };
}

export async function requestEmailLink(email: string, turnstileToken?: string): Promise<EmailLinkResult> {
  const raw = await apiFetch<unknown>("/api/auth/email/request", {
    method: "POST",
    body: { email, ...(turnstileToken ? { turnstileToken } : {}) },
  });
  const body = asRecord(raw);
  return { devLink: typeof body.devLink === "string" ? body.devLink : null };
}

export async function logout(): Promise<void> {
  await apiFetch<unknown>("/api/auth/logout", { method: "POST", body: {} });
}
