import type { ChatMessage, MeterUpdate, ReviewedMessage } from "@tlc/shared";
import { recomputeScore } from "@tlc/moderation";
import { PROVISIONAL_SEVERITY, type Store } from "./store.js";

/** 把滑動視窗訊息轉成重算輸入；flagged 待複查用暫定嚴重度，未 flag 視為切題 */
export function toReviewed(messages: ChatMessage[], userId: string): ReviewedMessage[] {
  return messages.filter((m) => m.userId === userId).map((m) => {
    if (m.reviewStatus === "confirmed_off_topic") {
      return { id: m.id, userId, at: m.at, severity: m.severity ?? PROVISIONAL_SEVERITY, verdict: "off_topic" as const };
    }
    if (m.reviewStatus === "pending" && m.flagged) {
      return { id: m.id, userId, at: m.at, severity: m.severity ?? PROVISIONAL_SEVERITY, verdict: "pending" as const };
    }
    return { id: m.id, userId, at: m.at, severity: m.severity ?? 0, verdict: "on_topic" as const };
  });
}

export async function computeMeter(
  store: Store, roomId: string, userId: string, now: number, provisional: boolean,
): Promise<MeterUpdate> {
  const [messages, hardViolations] = await Promise.all([
    store.listMessages(roomId),
    store.listHardViolations(roomId, userId),
  ]);
  const breakdown = recomputeScore({
    messages: toReviewed(messages, userId),
    hardViolations,
    now,
  });
  const trend = await store.appendMeterHistory(roomId, userId, { at: now, score: breakdown.score });
  return { roomId, score: breakdown.score, provisional, trend, lastRecalculatedAt: now };
}
