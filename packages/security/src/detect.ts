import type { HardViolation, HardViolationKind } from "@tlc/shared";
import { normalizeText } from "./normalize.js";

/**
 * 硬違規偵測：外部連結 / 聯絡方式 / 引流。
 *
 * 設計原則：
 * - 輸入先截斷 2000 字元，只用固定長度、無巢狀量詞的正則與線性掃描，防 ReDoS。
 * - 評分制減誤傷：平台詞（LINE/IG/…）單獨出現只計低分不攔截，
 *   必須搭配加好友意圖、ID 詞 + 帳號樣式、@帳號或數字串才達攔截門檻。
 *   例：「新聞說 LINE 當機」「討論 IG 演算法」不攔；「加我 LINE abc123」攔。
 * - reason 只描述類別，永遠不含使用者原文片段。
 */

export const DETECT_MAX_LEN = 2000;
/** 達此分數才回傳違規；低於此視為正常討論。 */
export const HARD_VIOLATION_THRESHOLD = 60;

interface Candidate {
  kind: HardViolationKind;
  score: number;
  reason: string;
}

const TLDS =
  "com|tw|net|org|io|me|gg|ly|co|app|xyz|cn|jp|cc|info|biz|site|online|top|vip|club|link|live|tv|ai|dev|page|store|shop|fun|icu|pro|mobi|asia|hk|kr|sg|us|uk|de|fr";
const DOMAIN_RE = new RegExp(
  `(?:^|[^a-z0-9-@])([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.(?:${TLDS}))(?=$|[^a-z0-9-])`,
);
const URL_SCHEME_RE = /https?:\/\/[^\s]+/;
const WWW_RE = new RegExp(`(?:^|[^a-z0-9])www\\.[a-z0-9-]+\\.[a-z]{2,}(?=$|[^a-z0-9-])`);
const SHORT_URL_RE =
  /(?:^|[^a-z0-9])(bit\.ly|tinyurl\.com|t\.co|reurl\.cc|ppt\.cc|is\.gd|youtu\.be|goo\.gl|ow\.ly|buff\.ly|rb\.gy|cutt\.ly|shorturl\.at)(?=$|[^a-z0-9-])/;
// compact 形短網址（拆字/去點）；youtu.be->youtube、t.co->tco 與一般詞彙衝突，故不列入
const SHORT_URL_COMPACT = ["bitly", "tinyurl", "reurlcc", "pptcc", "isgd", "rbgy", "cuttly"];
const IPV4_RE = /(?:^|[^0-9.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?=$|[^0-9.])/g;
const EMAIL_RE = /[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z]{2,24}(?=$|[^a-z0-9-])/;
// @ 後直接接已知信箱網域但缺點：abc@gmailcom
const EMAIL_NODOT_RE =
  /[a-z0-9][a-z0-9._%+-]{0,63}@(?:gmail|yahoo|hotmail|outlook|icloud|qq|163|126)(?:com|tw|net)(?=$|[^a-z0-9])/;
const AT_HANDLE_RE = /@[a-z0-9][a-z0-9._-]{2,29}/;
// 含數字的帳號樣式 token（如 abc123、a1b2c3）
const ID_TOKEN_RE = /(?<![a-z0-9])[a-z][a-z0-9._-]{2,29}\d[a-z0-9._-]*(?![a-z0-9])/;

/** 把混淆寫法還原成可比對形：[dot]/(點)/。 -> .，[at]/(小老鼠) -> @，去符號周邊空白。 */
function deobfuscate(lowerText: string): string {
  let s = lowerText;
  s = s.replace(/[[({（【]\s*(?:dot|點)\s*[\])}）】]/g, ".");
  s = s.replace(/[[({（【]\s*(?:at|小老鼠|@)\s*[\])}）】]/g, "@");
  s = s.replace(/小老鼠/g, "@");
  // 中文句號夾在英數之間視為點：google。com
  s = s.replace(/([a-z0-9])。([a-z0-9])/g, "$1.$2");
  // 「點」夾在英數之間：example點com / gmail 點 com
  s = s.replace(/([a-z0-9])\s*點\s*([a-z0-9])/g, "$1.$2");
  // 英文 dot / at 夾在英數之間：example dot com / john at gmail
  s = s.replace(/([a-z0-9])\s+dot\s+([a-z0-9])/g, "$1.$2");
  s = s.replace(/([a-z0-9])\s+at\s+([a-z0-9])/g, "$1@$2");
  // 符號周邊空白：google . com、john @ gmail . com、192 . 168 . 0 . 1
  s = s.replace(/\s*([.@/:])\s*/g, "$1");
  return s;
}

/** leet 還原（僅供平台詞比對）：L1NE -> line */
function leetFold(compact: string): string {
  return compact.replace(/[013457@$]/g, (ch) => {
    switch (ch) {
      case "0":
        return "o";
      case "1":
        return "i";
      case "3":
        return "e";
      case "4":
        return "a";
      case "5":
        return "s";
      case "7":
        return "t";
      case "@":
        return "a";
      default:
        return "s";
    }
  });
}

interface PlatformDef {
  /** 英數別名（小寫） */
  aliases: string[];
  /** 中文別名 */
  zh: string[];
}

const PLATFORMS: PlatformDef[] = [
  { aliases: ["line"], zh: [] }, // 「賴」另以守衛正則處理（避開賴床/依賴）
  { aliases: ["telegram", "tg"], zh: ["電報"] },
  { aliases: ["wechat", "weixin", "wx"], zh: ["微信"] },
  { aliases: ["instagram", "ig"], zh: [] },
  { aliases: ["discord", "dc"], zh: [] },
  { aliases: ["whatsapp"], zh: [] },
  { aliases: ["facebook", "fb"], zh: ["臉書"] },
  { aliases: ["threads"], zh: [] },
  { aliases: ["tiktok"], zh: ["抖音"] },
  { aliases: ["qq"], zh: [] },
  { aliases: ["twitter"], zh: ["推特"] },
  { aliases: ["gmail", "email"], zh: ["信箱", "電子郵件"] },
];

/**
 * 平台別名是否出現。
 * - text 形：英數邊界比對（line: / line帳號 / 加 line 皆可，online/lineup 不算）
 * - compact / leet 形：拆字還原後比對，但前後不得緊貼英文字母
 *   （避免 online 含 line、big 含 ig）；前為中文、後接中文/數字/@ 視為有效。
 */
function aliasPresent(alias: string, text: string, compact: string, leet: string): boolean {
  const tokenRe = new RegExp(`(?<![a-z0-9])${alias}(?![a-z0-9])`);
  if (tokenRe.test(text)) return true;
  for (const hay of [compact, leet]) {
    let idx = hay.indexOf(alias);
    while (idx !== -1) {
      const before = idx > 0 ? hay[idx - 1]! : "";
      const after = idx + alias.length < hay.length ? hay[idx + alias.length]! : "";
      const beforeOk = before === "" || !/[a-z]/.test(before);
      const afterOk = after === "" || !/[a-z]/.test(after);
      if (beforeOk && afterOk) return true;
      idx = hay.indexOf(alias, idx + 1);
    }
  }
  return false;
}

function platformPresent(text: string, compact: string, leet: string): boolean {
  // 「賴」：避開賴床/賴皮/賴帳/依賴/信賴/耍賴
  if (/(?<![依信耍無])賴(?![床皮帳賬])/.test(text)) return true;
  // t.me / discord.gg 直接視為平台引流連結
  if (/(?:^|[^a-z0-9])(?:t\.me|discord\.gg)(?=$|[^a-z0-9-])/.test(text)) return true;
  for (const p of PLATFORMS) {
    for (const zh of p.zh) {
      if (compact.includes(zh)) return true;
    }
    for (const alias of p.aliases) {
      if (aliasPresent(alias, text, compact, leet)) return true;
    }
  }
  return false;
}

const STRONG_INTENT = [
  "加我",
  "加好友",
  "加一下",
  "加賴",
  "加line",
  "搜尋",
  "搜索",
  "私訊我",
  "私信我",
  "聯絡我",
  "联系我",
  "追蹤我",
  "加群",
  "addme",
  "dmme",
  "followme",
];
const WEAK_INTENT = ["帳號", "账号", "帳戶", "用戶名", "用户名", "username", "帳號是", "id是", "id:"];

const ZH_DIGIT_MAP: Record<string, string> = {
  零: "0", 〇: "0", 洞: "0", 一: "1", 幺: "1", 二: "2", 兩: "2",
  三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9",
};

/** 擷取文字中的數字序列（中文數字先還原，分隔符號允許空白/-/.()），回傳純數字串陣列。 */
function digitTextSequences(lowerText: string): string[] {
  const converted = lowerText.replace(/[零〇洞一幺二兩三四五六七八九]/g, (ch) => ZH_DIGIT_MAP[ch] ?? ch);
  const out: string[] = [];
  const re = /\+?\d(?:[\s\-().]*\d)*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(converted)) !== null) {
    out.push(m[0].replace(/\D/g, ""));
    if (out.length > 64) break;
  }
  return out;
}

export function detectHardViolation(raw: string): HardViolation | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const truncated = raw.slice(0, DETECT_MAX_LEN);
  const { text, compact } = normalizeText(truncated);
  if (!text) return null;
  const lower = text.toLowerCase();
  const deobf = deobfuscate(lower);
  const leet = leetFold(compact);
  // 手機專用還原：洞=0、幺=1（compact 已處理標準中文數字與全形）

  const candidates: Candidate[] = [];
  const add = (kind: HardViolationKind, score: number, reason: string) =>
    candidates.push({ kind, score, reason });

  // --- 短網址（優先於一般網域，給更精確 kind） ---
  if (SHORT_URL_RE.test(deobf) || SHORT_URL_COMPACT.some((s) => compact.includes(s))) {
    add("short_url", 95, "偵測到疑似短網址");
  }

  // --- URL / 網域 ---
  if (URL_SCHEME_RE.test(deobf) || WWW_RE.test(deobf)) {
    add("url", 95, "偵測到疑似外部連結");
  } else if (DOMAIN_RE.test(deobf)) {
    add("url", 90, "偵測到疑似外部網域");
  } else if (/(?:https?|www)[a-z0-9]{2,}(?:com|tw|net|org|io|me|gg|co|app|xyz|cc)(?![a-z])/.test(compact)) {
    // 拆字形：h t t p g o o g l e c o m / w w w example com
    add("url", 90, "偵測到疑似混淆外部連結");
  }

  // --- IPv4 直連 ---
  IPV4_RE.lastIndex = 0;
  let ipMatch: RegExpExecArray | null;
  while ((ipMatch = IPV4_RE.exec(deobf)) !== null) {
    const octets = [ipMatch[1], ipMatch[2], ipMatch[3], ipMatch[4]].map(Number);
    if (octets.every((o) => o >= 0 && o <= 255)) {
      add("ip_address", 90, "偵測到疑似 IP 位址");
      break;
    }
  }

  // --- Email（含 [at]/(小老鼠)/at 變形，deobf 已還原） ---
  if (EMAIL_RE.test(deobf) || EMAIL_NODOT_RE.test(deobf)) {
    add("email", 90, "偵測到疑似電子郵件地址");
  }

  // --- 台灣手機（含拆字/全形/中文數字還原） ---
  // 以「數字序列」為單位（允許空白/-/.() 分隔），中文詞彙會切斷序列，
  // 避免「第09場 12345678人」這類跨詞拼接誤判。
  const digitSequences = digitTextSequences(lower);
  if (digitSequences.some((d) => /^(?:8860?9\d{8}|09\d{8})$/.test(d))) {
    add("phone", 90, "偵測到疑似電話號碼");
  }

  // --- 平台 + 意圖 / ID 評分 ---
  const hasPlatform = platformPresent(lower, compact, leet);
  // 排除常見誤觸詞組：參加/增加（含「加我」子串）、搜尋引擎/功能/紀錄
  const intentCompact = compact
    .replace(/參加|增加/g, "")
    .replace(/搜尋引擎|搜尋功能|搜尋紀錄|搜索功能/g, "");
  const strongIntent =
    STRONG_INTENT.some((k) => intentCompact.includes(k)) ||
    // 加 + 平台詞（加dc/加tg/加ig…）
    /加(?:line|tg|ig|dc|fb|wx|qq|賴|微信|telegram|instagram|discord|facebook|wechat|threads|tiktok|抖音|whatsapp)/.test(
      intentCompact,
    );
  const weakIntent =
    WEAK_INTENT.some((k) => compact.includes(k)) ||
    /(?<![a-z0-9])id(?![a-z0-9])/.test(lower);
  const atHandle = AT_HANDLE_RE.test(lower);
  // 數字串 ID（如 QQ 號）；排除日期形 19/20 開頭 8 碼
  const digitRun = digitSequences.some(
    (d) => d.length >= 6 && !(d.length === 8 && /^(?:19|20)/.test(d)),
  );
  const idToken = ID_TOKEN_RE.test(lower);
  const PLATFORM_ALT =
    "line|telegram|tg|ig|instagram|dc|discord|fb|facebook|wx|wechat|qq|threads|tiktok|whatsapp|賴|微信|信箱";
  // 平台詞後接 :/：/= + token（如 LINE: abc）
  const colonId = new RegExp(
    `(?:${PLATFORM_ALT})\\s*[:：=]\\s*[a-z0-9][a-z0-9._-]{2,29}`,
  ).test(lower);
  // 「我的IG是xyz」或「IG是xyz_123」：是+token 需有所有格語境或 token 含數字/符號，
  // 避免「IG是Meta的產品」誤判。
  const shiMatch = new RegExp(
    `(我的|加我)?\\s*(?:${PLATFORM_ALT})\\s*是\\s*([a-z0-9][a-z0-9._-]{2,29})`,
  ).exec(lower);
  const shiId = !!shiMatch && (!!shiMatch[1] || /[0-9._-]/.test(shiMatch[2]!));
  // 帳號後直接接英數 token（如 帳號xyzabc）
  const accountId =
    /(?:帳號|账号|帳戶)\s*[:：=是]?\s*[a-z0-9][a-z0-9._-]{2,29}/.test(lower) ||
    /(?<![a-z0-9])id\s*[:：=]\s*[a-z0-9][a-z0-9._-]{2,29}/.test(lower);

  let contactScore = 0;
  if (hasPlatform) contactScore += 30;
  if (strongIntent) contactScore += 40;
  if (weakIntent) contactScore += 20;
  if (atHandle) contactScore += 40;
  else if (colonId || shiId || accountId) contactScore += 40;
  else if (digitRun) contactScore += 35;
  else if (idToken) contactScore += 25;

  if (hasPlatform && contactScore >= 70) {
    add("contact", Math.min(95, contactScore), "偵測到疑似外部聯絡方式引流");
  } else if (!hasPlatform && strongIntent && (atHandle || colonId || shiId || accountId || idToken)) {
    // 引流組合：加我 + 帳號樣式（無平台詞也攔）
    add("solicitation", 85, "偵測到疑似引流組合");
  }

  if (candidates.length === 0) return null;
  // 同分時以較具體的類別優先（短網址 > Email > 手機 > 連結 > IP > 引流）
  const priority: Record<HardViolationKind, number> = {
    short_url: 6,
    email: 5,
    phone: 4,
    url: 3,
    ip_address: 2,
    contact: 1,
    solicitation: 0,
  };
  candidates.sort((a, b) => b.score - a.score || priority[b.kind] - priority[a.kind]);
  const best = candidates[0]!;
  if (best.score < HARD_VIOLATION_THRESHOLD) return null;
  return { kind: best.kind, score: Math.max(0, Math.min(100, best.score)), reason: best.reason };
}
