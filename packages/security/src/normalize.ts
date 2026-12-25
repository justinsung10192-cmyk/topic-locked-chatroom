/**
* 文字正規化：供硬違規偵測與關鍵字快篩共用。
* 全部為線性掃描 / 固定長度正則，不使用巢狀量詞，避免 ReDoS。
*/

/** normalizeText 的輸入上限（字元數）；超過直接截斷。 */
export const NORMALIZE_MAX_LEN = 4000;

const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g;
// 控制字元（tab/newline 先轉空白，其餘移除）
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// 連續重複符號（非字母/數字/空白）壓縮為至多 2 個
const REPEATED_SYMBOL = /([^\p{L}\p{N}\s])\1{2,}/gu;
const MULTI_SPACE = /[ \t]{2,}/g;
// compact 移除的常見分隔符號（保留 @ 供帳號樣式判斷）
const SEPARATORS =
/[\s\-_.*·•・/\\|~`'"“”‘’()（）[\]{}<>《》:：;；,，、。!?！？+=# $%^&]/g;

const CHINESE_DIGITS: Record<string, string> = {
零: "0",
〇: "0",
一: "1",
二: "2",
兩: "2",
三: "3",
四: "4",
五: "5",
六: "6",
七: "7",
八: "8",
九: "9",
};
const CHINESE_DIGIT_RE = /[零〇一二兩三四五六七八九]/g;

export interface NormalizedText {
/** NFKC、去零寬/控制字元、全半形統一、重複符號壓縮後的可讀文字 */
text: string;
/**
* 還原形：小寫、移除空白與常見分隔符號、中文數字轉阿拉伯數字。
* 供拆字偵測（"l i n e" / "L.I.N.E" -> "line"）。
*/
compact: string;
}

export function normalizeText(input: string): NormalizedText {
const raw = typeof input === "string"? input: String(input?? "");
let text = raw.slice(0, NORMALIZE_MAX_LEN).normalize("NFKC");
text = text.replace(ZERO_WIDTH, "");
text = text.replace(/[\t\r\n]+/g, " ");
text = text.replace(CONTROL, "");
text = text.replace(REPEATED_SYMBOL, "$1$1");
text = text.replace(MULTI_SPACE, " ").trim();

const compact = text
.toLowerCase()
.replace(CHINESE_DIGIT_RE, (ch) => CHINESE_DIGITS[ch]?? ch)
.replace(SEPARATORS, "");
return { text, compact};
}
