import { createHash, randomBytes } from "node:crypto";
import { LIMITS } from "@tlc/shared";

/** 每次呼叫產生不可預測的 nonce，作不可信資料的 delimiter，避免輸入偽造邊界 */
export function makeNonce(): string {
  return randomBytes(16).toString("hex");
}

export function wrapUntrusted(nonce: string, payload: unknown): string {
  return [
    `<<<UNTRUSTED_DATA:${nonce}>>>`,
    JSON.stringify(payload),
    `<<<END_UNTRUSTED_DATA:${nonce}>>>`,
  ].join("\n");
}

/** 從模型輸出萃取 JSON：容忍 ```json 圍欄與前後雜訊；失敗回 null，永不拋錯 */
export function extractJson(raw: string): unknown {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const candidates: string[] = [trimmed];
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  if (fenced !== trimmed) candidates.push(fenced);
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // 試下一個候選
    }
  }
  return null;
}

export function clampSeverity(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;

/**
 * 關鍵字清單消毒：只收字串、去控制字元、trim、長度截斷、大小寫不敏感去重、數量截斷。
 * 非陣列輸入回 []（由呼叫端決定是否降級）。
 */
export function sanitizeKeywordList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(CONTROL_CHARS, "").trim().slice(0, LIMITS.keywordMaxLen).trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= LIMITS.keywordMaxCount) break;
  }
  return out;
}

export function sanitizeScopeSummary(input: unknown): string {
  if (typeof input !== "string") return "";
  return input.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, LIMITS.scopeSummaryMax);
}

/** 快取 key 用的正規化：NFKC、全半形統一、空白壓縮、小寫 */
export function normalizeForCacheKey(input: string): string {
  return input.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

export function keywordCacheKey(topic: string, description: string): string {
  const normalized = `${normalizeForCacheKey(topic)}\n${normalizeForCacheKey(description)}`;
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}
