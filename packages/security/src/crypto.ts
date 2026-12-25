import { createHash, createHmac, randomBytes } from "node:crypto";
import { hash as argonHash, verify as argonVerify, Algorithm } from "@node-rs/argon2";

/** HMAC-SHA256 hex；secret 為空直接拋錯，避免無密鑰雜湊被彩虹表還原。 */
function hmacHex(value: string, secret: string): string {
  if (!secret) throw new Error("HMAC secret must not be empty");
  return createHmac("sha256", secret).update(value, "utf8").digest("hex");
}

/** IP 僅以 HMAC 雜湊保存/比對，永不存原文。 */
export function hashIp(ip: string, secret: string): string {
  return hmacHex(ip, secret);
}

/** 裝置指紋僅以 HMAC 雜湊保存/比對，永不存原文。 */
export function hashFingerprint(fp: string, secret: string): string {
  return hmacHex(fp, secret);
}

/**
 * Argon2id 密碼雜湊（algorithm=2）。
 * 參數採 OWASP 建議量級：19 MiB、2 次迭代、平行度 1。
 */
export async function hashPassword(pw: string): Promise<string> {
  return argonHash(pw, {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

export async function verifyPassword(hash: string, pw: string): Promise<boolean> {
  try {
    return await argonVerify(hash, pw);
  } catch {
    return false;
  }
}

/** 邀請碼：18 bytes 隨機 base64url（24 字元）；DB 只存 SHA-256 雜湊。 */
export function generateInviteCode(): { code: string; codeHash: string } {
  const code = randomBytes(18).toString("base64url");
  return { code, codeHash: hashInviteCode(code) };
}

export function hashInviteCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}
