/**
 * 複查週期：掃 dirty/活躍房 → 分散式鎖 → 雙軌打包（flagged 優先 + 最近視窗）
 * → AI 複查（無 provider 時降級以快篩為準，不跳過踢人）→ 整體重算
 * → publish message:updated / meter:update（私有）→ >=100 原子踢人 + 多維冷卻
 * → 閒置房清理 → 清 dirty。
 */
import type { ChatMessage, MeterUpdate, ReviewedMessage } from "@tlc/shared";
import { reviewRoom, type LLMProvider } from "@tlc/ai-adapter";
import { recomputeScore } from "@tlc/moderation";
import { createLogger } from "@tlc/security";
import {
  cooldownSubject, GLOBAL_COOLDOWN_ROOM, PROVISIONAL_SEVERITY, type WorkerStore,
} from "./store.js";

const log = createLogger("worker:cycle");

/** worker -> api 事件（與 apps/api/src/context.ts WorkerEvent 對齊） */
export type WorkerEvent =
  | { type: "message:updated"; roomId: string; message: ChatMessage }
  | { type: "meter:update"; roomId: string; userId: string; meter: MeterUpdate }
  | { type: "kicked"; roomId: string; userId: string; until: number }
  | { type: "room:closed"; roomId: string }
  | { type: "review:stats"; aiCalls: number; aiFailures: number; degraded?: boolean };

export interface CycleDb {
  rooms: { updateStatus(id: string, status: "active" | "closed"): Promise<void> };
  audit?: { insert(rec: { type: string; actorId: string | null; roomId: string | null; summary: string; at: number }): Promise<void> };
}

export interface CycleDeps {
  store: WorkerStore;
  db?: CycleDb;
  provider: LLMProvider | null;
  publish: (event: WorkerEvent) => void | Promise<void>;
  now?: () => number;
  config?: {
    reviewWindowMessages?: number;
    cooldownSec?: number;
    roomIdleCloseSec?: number;
    lockTtlMs?: number;
  };
}

export interface CycleSummary {
  roomsScanned: number;
  roomsReviewed: number;
  roomsSkipped: string[];
  kicked: { roomId: string; userId: string }[];
  closedRooms: string[];
  degradedRooms: string[];
}

function toReviewed(messages: ChatMessage[], userId: string): ReviewedMessage[] {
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

export async function runReviewCycle(deps: CycleDeps): Promise<CycleSummary> {
  const { store, db, provider, publish } = deps;
  const now = deps.now ? deps.now() : Date.now();
  const reviewWindow = deps.config?.reviewWindowMessages ?? 40;
  const cooldownSec = deps.config?.cooldownSec ?? 30 * 60;
  const idleCloseSec = deps.config?.roomIdleCloseSec ?? 45;
  const lockTtlMs = deps.config?.lockTtlMs ?? 60_000;

  const summary: CycleSummary = {
    roomsScanned: 0, roomsReviewed: 0, roomsSkipped: [], kicked: [], closedRooms: [], degradedRooms: [],
  };
  let aiCalls = 0;
  let aiFailures = 0;

  const [dirty, active] = await Promise.all([store.listDirtyRooms(), store.listActiveRooms()]);
  const dirtySet = new Set(dirty);
  const roomIds = [...new Set([...dirty, ...active])];
  summary.roomsScanned = roomIds.length;

  for (const roomId of roomIds) {
    try {
      const members = await store.listMembers(roomId);

      // 閒置房清理（全員離開逾時：清訊息/關鍵字、status closed、冷卻保留）
      if (members.length === 0) {
        let emptySince = await store.getEmptySince(roomId);
        if (emptySince === null) {
          await store.setEmptySince(roomId, now);
          emptySince = now;
        }
        if (now - emptySince >= idleCloseSec * 1000) {
          await store.clearRoom(roomId);
          await db?.rooms.updateStatus(roomId, "closed");
          await publish({ type: "room:closed", roomId });
          summary.closedRooms.push(roomId);
        } else {
          summary.roomsSkipped.push(roomId);
        }
        continue;
      }

      if (!dirtySet.has(roomId)) { summary.roomsSkipped.push(roomId); continue; } // 無新訊息跳過
      if (!(await store.tryAcquireReviewLock(roomId, lockTtlMs))) {
        summary.roomsSkipped.push(roomId); // 鎖不到（其他 worker 處理中）跳過
        continue;
      }
      try {
        const kw = await store.getKeywords(roomId);
        const messages = await store.listMessages(roomId);
        if (!kw || messages.length === 0) {
          await store.clearDirty(roomId);
          summary.roomsSkipped.push(roomId);
          continue;
        }

        // 雙軌打包：flagged 待複查優先 + 最近視窗，去重後依時間排序
        const packMap = new Map<string, ChatMessage>();
        for (const m of messages.filter((x) => x.flagged && x.reviewStatus === "pending")) packMap.set(m.id, m);
        for (const m of messages.slice(-reviewWindow)) packMap.set(m.id, m);
        const pack = [...packMap.values()].sort((a, b) => a.at - b.at);

        const byId = new Map(messages.map((m) => [m.id, { ...m }]));
        let degraded = false;
        if (provider) {
          aiCalls += 1;
          const results = await reviewRoom(provider, {
            topic: kw.topic, description: kw.description, scopeSummary: kw.scopeSummary,
            keywords: {
              onTopicKeywords: kw.onTopicKeywords,
              offTopicKeywords: kw.offTopicKeywords,
              scopeSummary: kw.scopeSummary,
            },
            messages: pack.map((m) => ({ id: m.id, userId: m.userId, text: m.text, flagged: m.flagged, at: m.at })),
          });
          if (results.length === 0 && pack.length > 0) { degraded = true; aiFailures += 1; }
          for (const r of results) {
            const m = byId.get(r.messageId);
            if (!m) continue; // 幻覺 ID 已由 ai-adapter 丟棄，這裡再防一層
            if (r.verdict === "off_topic") {
              m.flagged = true; m.reviewStatus = "confirmed_off_topic"; m.severity = r.severity;
            } else {
              m.flagged = false; m.reviewStatus = "cleared"; m.severity = r.severity;
            }
          }
        } else {
          degraded = true; // 無 AI key：以快篩結果為準（flagged severity=暫定值），不跳過踢人
        }
        if (degraded) {
          summary.degradedRooms.push(roomId);
          for (const m of byId.values()) {
            if (m.flagged && m.reviewStatus === "pending" && m.severity === null) {
              m.severity = PROVISIONAL_SEVERITY;
            }
          }
        }

        const updated = [...byId.values()].sort((a, b) => a.at - b.at);
        await store.replaceMessages(roomId, updated);
        for (const m of updated) {
          const before = messages.find((x) => x.id === m.id);
          if (before && (before.flagged !== m.flagged
            || before.reviewStatus !== m.reviewStatus || before.severity !== m.severity)) {
            await publish({ type: "message:updated", roomId, message: m });
          }
        }

        // 每位成員整體重算（不是增量加分）
        for (const member of members) {
          const hardViolations = await store.listHardViolations(roomId, member.userId);
          const breakdown = recomputeScore({
            messages: toReviewed(updated, member.userId),
            hardViolations,
            now,
          });
          const trend = await store.appendMeterHistory(roomId, member.userId,
            { at: now, score: breakdown.score });
          await publish({
            type: "meter:update", roomId, userId: member.userId,
            meter: { roomId, score: breakdown.score, provisional: degraded, trend, lastRecalculatedAt: now },
          });

          if (breakdown.score >= 100 || breakdown.shouldKick) {
            // 原子踢人：tryKick 成功才算踢（多 worker/多週期只踢一次）
            const kicked = await store.tryKick(roomId, cooldownSubject.user(member.userId), cooldownSec);
            if (!kicked) continue;
            await store.tryKick(roomId, cooldownSubject.ip(member.ipHash), cooldownSec);
            await store.tryKick(roomId, cooldownSubject.fp(member.fpHash), cooldownSec);
            await store.tryKick(GLOBAL_COOLDOWN_ROOM, cooldownSubject.user(member.userId), cooldownSec);
            await store.tryKick(GLOBAL_COOLDOWN_ROOM, cooldownSubject.ip(member.ipHash), cooldownSec);
            await store.tryKick(GLOBAL_COOLDOWN_ROOM, cooldownSubject.fp(member.fpHash), cooldownSec);
            await store.removeMember(roomId, member.userId);
            await db?.audit?.insert({
              type: "room.kick", actorId: member.userId, roomId,
              summary: `auto kick score=${breakdown.score} degraded=${degraded}`, at: now,
            });
            await publish({ type: "kicked", roomId, userId: member.userId, until: now + cooldownSec * 1000 });
            summary.kicked.push({ roomId, userId: member.userId });
          }
        }

        await store.clearDirty(roomId);
        summary.roomsReviewed += 1;
      } finally {
        await store.releaseReviewLock(roomId);
      }
    } catch (e) {
      // 單房失敗不中斷整輪；dirty 保留下輪重試
      log.error("review room failed", { roomId, err: String(e) });
      summary.roomsSkipped.push(roomId);
    }
  }

  if (aiCalls > 0 || summary.degradedRooms.length > 0) {
    await publish({ type: "review:stats", aiCalls, aiFailures, degraded: summary.degradedRooms.length > 0 });
  }
  return summary;
}
