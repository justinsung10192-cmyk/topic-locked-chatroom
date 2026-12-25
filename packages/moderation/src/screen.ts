import type { KeywordSet, ScreenResult } from "@tlc/shared";
import { normalizeText } from "@tlc/security";

/**
 * 關鍵字快篩：正規化後以 compact 包含比對（防拆字，如「棒 球」「b a s e」）。
 * 疑似離題 = 命中 off 且（未命中 on 或 off 命中數 > on）。
 * 短訊息（<=3 字，如「好」「哈哈」）不判離題。
 */
export function screenMessage(text: string, kw: KeywordSet): ScreenResult {
  const { text: normalized, compact } = normalizeText(text ?? "");

  const match = (keywords: string[]): string[] => {
    const out: string[] = [];
    for (const keyword of keywords ?? []) {
      const kwCompact = normalizeText(keyword).compact;
      if (kwCompact && compact.includes(kwCompact) && !out.includes(keyword)) {
        out.push(keyword);
      }
    }
    return out;
  };

  const matchedOnTopic = match(kw.onTopicKeywords);
  const matchedOffTopic = match(kw.offTopicKeywords);

  const charCount = [...normalized].length;
  if (charCount <= 3 || compact.length <= 3) {
    return { suspectedOffTopic: false, matchedOnTopic, matchedOffTopic, provisionalSeverity: 0 };
  }

  const on = matchedOnTopic.length;
  const off = matchedOffTopic.length;
  const suspectedOffTopic = off > 0 && (on === 0 || off > on);

  let provisionalSeverity = 0;
  if (off > 0) {
    const ratio = off / (off + on); // off 佔比
    const countFactor = Math.min(1, off / 3); // 命中越多越確定
    if (suspectedOffTopic) {
      provisionalSeverity = Math.round((40 + 60 * ratio) * (0.5 + 0.5 * countFactor));
    } else {
      // 有 off 命中但 on 不少於 off：僅低度暫定分數，待 AI 複查校準
      provisionalSeverity = Math.round(30 * ratio * countFactor);
    }
  }

  return {
    suspectedOffTopic,
    matchedOnTopic,
    matchedOffTopic,
    provisionalSeverity: Math.max(0, Math.min(100, provisionalSeverity)),
  };
}
