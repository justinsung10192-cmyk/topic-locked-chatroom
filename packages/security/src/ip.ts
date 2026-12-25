/**
 * 客戶端 IP 擷取：只有直連來源（remoteAddress）在受信任代理白名單時，
 * 才信任 X-Forwarded-For；否則忽略該標頭，防偽造。
 */

function normalizeIp(ip: string): string {
  let s = ip.trim().toLowerCase();
  if (s.startsWith("::ffff:")) s = s.slice("::ffff:".length);
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  return s;
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function isValidIp(ip: string): boolean {
  if (parseIpv4(ip) !== null) return true;
  // IPv6 粗驗：含冒號且僅 hex/冒號/點
  return ip.includes(":") && /^[0-9a-f:.]+$/.test(ip);
}

/** 是否在受信任代理清單：支援精確 IP 與簡單 IPv4 CIDR（如 10.0.0.0/8）。 */
export function isTrustedProxy(ip: string, trustedProxies: string[]): boolean {
  const target = normalizeIp(ip);
  for (const entryRaw of trustedProxies) {
    const entry = entryRaw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes("/")) {
      const [base, prefixStr] = entry.split("/");
      const prefix = Number(prefixStr);
      const baseNum = base ? parseIpv4(normalizeIp(base)) : null;
      const targetNum = parseIpv4(target);
      if (baseNum === null || targetNum === null) continue;
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) continue;
      if (prefix === 0) return true;
      const mask = (0xffffffff << (32 - prefix)) >>> 0;
      if ((baseNum & mask) === (targetNum & mask)) return true;
    } else if (normalizeIp(entry) === target) {
      return true;
    }
  }
  return false;
}

export type HeaderMap = Record<string, string | string[] | undefined>;

export function extractClientIp(
  headers: HeaderMap,
  remoteAddress: string,
  trustedProxies: string[],
): string {
  const remote = normalizeIp(remoteAddress ?? "");
  if (!remote || !isTrustedProxy(remote, trustedProxies)) {
    return remote;
  }
  let xff: string | undefined;
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === "x-forwarded-for") {
      xff = Array.isArray(value) ? value.join(",") : value;
      break;
    }
  }
  if (!xff) return remote;
  const chain = xff
    .split(",")
    .map((s) => normalizeIp(s))
    .filter((s) => s.length > 0 && isValidIp(s));
  if (chain.length === 0) return remote;
  // 由右往左跳過受信任代理，第一個非受信任位址即客戶端；
  // 左側可能被偽造 prepend 的位址不會被採信。
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isTrustedProxy(chain[i]!, trustedProxies)) return chain[i]!;
  }
  return chain[0]!;
}
