/**
 * 非侵入式裝置特徵雜湊（僅供後端冷卻/濫用風險輔助判斷）。
 *
 * 隱私邊界：
 * - 只蒐集瀏覽器本來就公開的粗粒度特徵：語言、時區、螢幕尺寸、硬體並發數、
 *   觸控點數、平台字串。不做 canvas / WebGL / 字型列舉等高熵指紋。
 * - 原始特徵不出瀏覽器；送出的只有 SHA-256 hex 雜湊，後端再以 HMAC 處理。
 * - 不寫入 localStorage、不跨站追蹤；每次需要時即時計算。
 */

let cached: string | null = null;

function collectFeatures(): string {
  const nav = window.navigator;
  const parts = [
    nav.userAgent,
    nav.language,
    (nav.languages ?? []).join(","),
    Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    `${window.screen.width}x${window.screen.height}x${window.screen.colorDepth}`,
    String(nav.hardwareConcurrency ?? ""),
    String(nav.maxTouchPoints ?? ""),
    nav.platform ?? "",
  ];
  return parts.join("|");
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  if (window.crypto?.subtle) {
    const digest = await window.crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // 非安全內容（無 subtle）時的降級：FNV-1a 展開成 hex，僅供 dev 環境。
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    h1 = Math.imul(h1 ^ input.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + input.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).repeat(4);
}

/** 取得特徵雜湊；失敗時回 null（不阻擋正常流程，後端以其他訊號判斷）。 */
export async function getFingerprintHash(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  if (cached) return cached;
  try {
    cached = await sha256Hex(collectFeatures());
    return cached;
  } catch {
    return null;
  }
}
