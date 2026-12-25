/**
 * Cloudflare Turnstile 伺服器端驗證。
 * production 缺 secret 直接拋錯（fail-fast）；mock 僅 development + ALLOW_DEV_MOCKS。
 */

export const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_TIMEOUT_MS = 5000;

export type FetchFn = typeof fetch;

export async function verifyTurnstile(
  token: string,
  secret: string,
  remoteIp?: string,
  fetchFn: FetchFn = fetch,
): Promise<boolean> {
  if (!token || !secret) return false;
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set("remoteip", remoteIp);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURNSTILE_TIMEOUT_MS);
  try {
    const res = await fetchFn(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: unknown };
    return data.success === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface TurnstileEnv {
  NODE_ENV: string;
  ALLOW_DEV_MOCKS?: boolean;
  TURNSTILE_SECRET_KEY?: string;
}

export type TurnstileVerifier = (token: string, ip?: string) => Promise<boolean>;

export function createTurnstileVerifier(
  env: TurnstileEnv,
  fetchFn: FetchFn = fetch,
): TurnstileVerifier {
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  if (secret) {
    return (token, ip) => verifyTurnstile(token, secret, ip, fetchFn);
  }
  if (env.NODE_ENV === "development" && env.ALLOW_DEV_MOCKS) {
    return async () => true;
  }
  if (env.NODE_ENV === "production") {
    throw new Error("TURNSTILE_SECRET_KEY is required in production");
  }
  throw new Error(
    "TURNSTILE_SECRET_KEY is required unless NODE_ENV=development and ALLOW_DEV_MOCKS=true",
  );
}
