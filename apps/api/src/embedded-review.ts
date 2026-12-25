/**
 * dev 單機內嵌複查（WORKER_EMBEDDED=true 時由 api 排程呼叫）。
 * Memory 模式下 api/worker 不同程序無法共享狀態，故 api 內建同等邏輯；
 * 正式環境請跑 apps/worker 獨立程序（邏輯與 apps/worker/src/cycle.ts 對齊，刻意重複）。
 */
import type { ChatMessage } from "@tlc/shared";
import { reviewRoom, type LLMProvider } from "@tlc/ai-adapter";
import { recomputeScore } from "@tlc/moderation";
import type { AppContext, WorkerEvent } from "./context.js";
import { cooldownSubject, GLOBAL_COOLDOWN_ROOM, PROVISIONAL_SEVERITY } from "./store.js";
import { toReviewed } from "./meter.js";

export async function runEmbeddedReview(ctx: AppContext): Promise<void> {
  const { env, store, db } = ctx;
  const now = ctx.now();
  const cooldownSec = Math.round(env.COOLDOWN_MINUTES * 60);
  const [dirty, active] = await Promise.all([store.listDirtyRooms(), store.listActiveRooms()]);
  const roomIds = [...new Set([...dirty, ...active])];

  for (const roomId of roomIds) {
    // 閒置清房
    const members = await store.listMembers(roomId);
    if (members.length === 0) {
      const emptySince = await store.getEmptySince(roomId);
      if (emptySince !== null && now - emptySince >= env.ROOM_IDLE_CLOSE_SEC * 1000) {
        await ctx.closeRoomNow(roomId);
      }
      continue;
    }
    if (!dirty.includes(roomId)) continue; // 無新訊息跳過
    if (!(await store.tryAcquireReviewLock(roomId, 60_000))) continue;
    try {
      const kw = await store.getKeywords(roomId);
      const messages = await store.listMessages(roomId);
      if (!kw || messages.length === 0) { await store.clearDirty(roomId); continue; }

      const flagged = messages.filter((m) => m.flagged && m.reviewStatus === "pending");
      const recent = messages.slice(-env.REVIEW_WINDOW_MESSAGES);
      const packMap = new Map<string, ChatMessage>();
      for (const m of [...flagged, ...recent]) packMap.set(m.id, m);
      const pack = [...packMap.values()].sort((a, b) => a.at - b.at);

      let degraded = false;
      const byId = new Map(messages.map((m) => [m.id, { ...m }]));
      if (ctx.provider) {
        ctx.metrics.aiCalls += 1;
        const results = await reviewRoom(ctx.provider, {
          topic: kw.topic, description: kw.description, scopeSummary: kw.scopeSummary,
          keywords: { onTopicKeywords: kw.onTopicKeywords, offTopicKeywords: kw.offTopicKeywords, scopeSummary: kw.scopeSummary },
          messages: pack.map((m) => ({ id: m.id, userId: m.userId, text: m.text, flagged: m.flagged, at: m.at })),
        });
        if (results.length === 0 && pack.length > 0) { degraded = true; ctx.metrics.aiFailures += 1; }
        for (const r of results) {
          const m = byId.get(r.messageId);
          if (!m) continue;
          if (r.verdict === "off_topic") {
            m.flagged = true; m.reviewStatus = "confirmed_off_topic"; m.severity = r.severity;
          } else {
            m.flagged = false; m.reviewStatus = "cleared"; m.severity = r.severity;
          }
        }
      } else {
        degraded = true; // 無 AI key：以快篩為準，flagged 視為暫定嚴重度
      }
      if (degraded) {
        for (const m of byId.values()) {
          if (m.flagged && m.reviewStatus === "pending" && m.severity === null) m.severity = PROVISIONAL_SEVERITY;
        }
      }
      const updated = [...byId.values()].sort((a, b) => a.at - b.at);
      await store.replaceMessages(roomId, updated);
      for (const m of updated) {
        const before = messages.find((x) => x.id === m.id);
        if (before && (before.flagged !== m.flagged || before.reviewStatus !== m.reviewStatus || before.severity !== m.severity)) {
          await ctx.handleWorkerEvent({ type: "message:updated", roomId, message: m });
        }
      }

      for (const member of members) {
        const hardViolations = await store.listHardViolations(roomId, member.userId);
        const breakdown = recomputeScore({ messages: toReviewed(updated, member.userId), hardViolations, now });
        const trend = await store.appendMeterHistory(roomId, member.userId, { at: now, score: breakdown.score });
        const event: WorkerEvent = {
          type: "meter:update", roomId, userId: member.userId,
          meter: { roomId, score: breakdown.score, provisional: degraded, trend, lastRecalculatedAt: now },
        };
        await ctx.handleWorkerEvent(event);
        if (breakdown.score >= 100 || breakdown.shouldKick) {
          const kicked = await store.tryKick(roomId, cooldownSubject.user(member.userId), cooldownSec);
          if (!kicked) continue; // 已踢/冷卻中，只踢一次
          await store.tryKick(roomId, cooldownSubject.ip(member.ipHash), cooldownSec);
          await store.tryKick(roomId, cooldownSubject.fp(member.fpHash), cooldownSec);
          await store.tryKick(GLOBAL_COOLDOWN_ROOM, cooldownSubject.user(member.userId), cooldownSec);
          await store.tryKick(GLOBAL_COOLDOWN_ROOM, cooldownSubject.ip(member.ipHash), cooldownSec);
          await store.tryKick(GLOBAL_COOLDOWN_ROOM, cooldownSubject.fp(member.fpHash), cooldownSec);
          await store.removeMember(roomId, member.userId);
          await db.audit.insert({
            type: "room.kick", actorId: member.userId, roomId,
            summary: `auto kick score=${breakdown.score} degraded=${degraded}`, at: now,
          });
          await ctx.handleWorkerEvent({ type: "kicked", roomId, userId: member.userId, until: now + cooldownSec * 1000 });
        }
      }
      await store.clearDirty(roomId);
    } finally {
      await store.releaseReviewLock(roomId);
    }
  }
}

export type { LLMProvider };
