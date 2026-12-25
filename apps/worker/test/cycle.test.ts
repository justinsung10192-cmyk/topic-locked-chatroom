import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@tlc/shared";
import type { LLMProvider } from "@tlc/ai-adapter";
import { runReviewCycle, type WorkerEvent } from "../src/cycle.js";
import { cooldownSubject, MemoryWorkerStore } from "../src/store.js";

const NOW = 1_700_000_000_000;

function msg(partial: Partial<ChatMessage> & { id: string }): ChatMessage {
  return {
    roomId: "room1", userId: "user1", displayName: "U1", text: "內容",
    at: NOW - 1000, flagged: false, reviewStatus: "none", severity: null,
    ...partial,
  };
}

async function seedStore(messages: ChatMessage[], members = ["user1"]) {
  const store = new MemoryWorkerStore(40);
  await store.setKeywords("room1", {
    onTopicKeywords: ["貓咪"], offTopicKeywords: ["股票"], scopeSummary: "貓咪飼養",
    degraded: false, topic: "貓咪飼養", description: "",
  });
  await store.addActiveRoom("room1");
  for (const userId of members) {
    await store.addMember("room1", {
      userId, displayName: userId, ipHash: `ip-${userId}`, fpHash: `fp-${userId}`,
      joinedAt: NOW - 60_000, lastSeenAt: NOW,
    });
  }
  for (const m of messages) await store.pushMessage("room1", m);
  await store.markDirty("room1");
  return store;
}

/**
 * Stub LLM：依 prompt 內容回傳複查結果 JSON。
 * verdicts 以 messageId 對應；格式依 prompt 是否提到 results 包裝決定。
 */
function stubProvider(verdicts: Record<string, { severity: number; verdict: string }>) {
  const calls: string[] = [];
  const provider: LLMProvider = {
    async chat(req) {
      calls.push(req.user);
      const prompt = `${req.system}\n${req.user}`;
      const results = Object.entries(verdicts)
        .filter(([id]) => prompt.includes(id))
        .map(([messageId, v]) => ({ messageId, severity: v.severity, verdict: v.verdict }));
      return /"results"|results\s*:/.test(prompt)
        ? JSON.stringify({ results })
        : JSON.stringify(results);
    },
  };
  return { provider, calls };
}

describe("runReviewCycle", () => {
  it("翻案 cleared：flagged 訊息複查切題後解除", async () => {
    const store = await seedStore([
      msg({ id: "m1", flagged: true, reviewStatus: "pending", text: "貓咪股票玩具" }),
    ]);
    const { provider } = stubProvider({ m1: { severity: 5, verdict: "on_topic" } });
    const events: WorkerEvent[] = [];
    const summary = await runReviewCycle({
      store, provider, publish: (e) => { events.push(e); }, now: () => NOW,
    });
    expect(summary.roomsReviewed).toBe(1);
    const messages = await store.listMessages("room1");
    expect(messages[0].flagged).toBe(false);
    expect(messages[0].reviewStatus).toBe("cleared");
    expect(events.some((e) => e.type === "message:updated")).toBe(true);
    const meter = events.find((e) => e.type === "meter:update");
    expect(meter && meter.type === "meter:update" && meter.userId).toBe("user1");
    expect(await store.listDirtyRooms()).toHaveLength(0);
  });

  it("漏網 confirmed_off_topic：未 flag 訊息複查離題後確認", async () => {
    const store = await seedStore([
      msg({ id: "m1", flagged: false, reviewStatus: "none", text: "隱晦的離題內容" }),
    ]);
    const { provider } = stubProvider({ m1: { severity: 80, verdict: "off_topic" } });
    await runReviewCycle({ store, provider, publish: () => {}, now: () => NOW });
    const messages = await store.listMessages("room1");
    expect(messages[0].flagged).toBe(true);
    expect(messages[0].reviewStatus).toBe("confirmed_off_topic");
    expect(messages[0].severity).toBe(80);
  });

  it("重算 >=100 踢人且只踢一次，並設定多維冷卻", async () => {
    const messages = Array.from({ length: 10 }, (_, i) =>
      msg({ id: `m${i}`, flagged: true, reviewStatus: "pending", at: NOW - 1000 + i, text: "股票投資" }));
    const store = await seedStore(messages);
    const verdicts = Object.fromEntries(messages.map((m) => [m.id, { severity: 100, verdict: "off_topic" }]));
    const { provider } = stubProvider(verdicts);
    const events: WorkerEvent[] = [];
    const publish = (e: WorkerEvent) => { events.push(e); };
    const summary = await runReviewCycle({ store, provider, publish, now: () => NOW });
    expect(summary.kicked).toEqual([{ roomId: "room1", userId: "user1" }]);
    expect(events.filter((e) => e.type === "kicked")).toHaveLength(1);
    expect(await store.listMembers("room1")).toHaveLength(0);
    expect((await store.isCoolingDown("room1", cooldownSubject.user("user1"))).cooling).toBe(true);
    expect((await store.isCoolingDown("room1", cooldownSubject.ip("ip-user1"))).cooling).toBe(true);
    expect((await store.isCoolingDown("room1", cooldownSubject.fp("fp-user1"))).cooling).toBe(true);

    // 重新加入成員並再跑一輪：冷卻原子性保證不重複踢
    await store.addMember("room1", {
      userId: "user1", displayName: "user1", ipHash: "ip-user1", fpHash: "fp-user1",
      joinedAt: NOW, lastSeenAt: NOW,
    });
    await store.markDirty("room1");
    const summary2 = await runReviewCycle({ store, provider, publish, now: () => NOW });
    expect(summary2.kicked).toHaveLength(0);
    expect(events.filter((e) => e.type === "kicked")).toHaveLength(1);
  });

  it("無新訊息房跳過（不呼叫 AI）", async () => {
    const store = await seedStore([msg({ id: "m1" })]);
    await store.clearDirty("room1");
    const { provider, calls } = stubProvider({ m1: { severity: 0, verdict: "on_topic" } });
    const summary = await runReviewCycle({ store, provider, publish: () => {}, now: () => NOW });
    expect(summary.roomsReviewed).toBe(0);
    expect(summary.roomsSkipped).toContain("room1");
    expect(calls).toHaveLength(0);
  });

  it("鎖衝突跳過該房", async () => {
    const store = await seedStore([msg({ id: "m1", flagged: true, reviewStatus: "pending" })]);
    await store.tryAcquireReviewLock("room1", 60_000);
    const { provider, calls } = stubProvider({ m1: { severity: 0, verdict: "on_topic" } });
    const summary = await runReviewCycle({ store, provider, publish: () => {}, now: () => NOW });
    expect(summary.roomsReviewed).toBe(0);
    expect(summary.roomsSkipped).toContain("room1");
    expect(calls).toHaveLength(0);
    expect(await store.listDirtyRooms()).toContain("room1"); // dirty 保留
  });

  it("provider null 降級：以快篩為準重算、標記 degraded、不跳過流程", async () => {
    const store = await seedStore([
      msg({ id: "m1", flagged: true, reviewStatus: "pending", text: "股票" }),
      msg({ id: "m2", flagged: true, reviewStatus: "pending", text: "基金" }),
    ]);
    const events: WorkerEvent[] = [];
    const summary = await runReviewCycle({
      store, provider: null, publish: (e) => { events.push(e); }, now: () => NOW,
    });
    expect(summary.degradedRooms).toContain("room1");
    const messages = await store.listMessages("room1");
    expect(messages[0].severity).toBe(60); // 暫定嚴重度
    expect(messages[0].reviewStatus).toBe("pending"); // 不假裝已確認
    const meter = events.find((e) => e.type === "meter:update");
    expect(meter && meter.type === "meter:update" && meter.meter.provisional).toBe(true);
    expect(await store.listDirtyRooms()).toHaveLength(0);
  });

  it("閒置房清理：清訊息/關鍵字、publish room:closed、冷卻保留", async () => {
    const store = await seedStore([msg({ id: "m1" })], []);
    await store.setEmptySince("room1", NOW - 120_000);
    await store.tryKick("room1", cooldownSubject.user("user1"), 600);
    const events: WorkerEvent[] = [];
    let dbStatus = "";
    const summary = await runReviewCycle({
      store, provider: null, publish: (e) => { events.push(e); }, now: () => NOW,
      db: { rooms: { updateStatus: async (_id, s) => { dbStatus = s; } } },
      config: { roomIdleCloseSec: 45 },
    });
    expect(summary.closedRooms).toContain("room1");
    expect(dbStatus).toBe("closed");
    expect(events.some((e) => e.type === "room:closed")).toBe(true);
    expect(await store.listMessages("room1")).toHaveLength(0);
    expect(await store.getKeywords("room1")).toBeNull();
    expect((await store.isCoolingDown("room1", cooldownSubject.user("user1"))).cooling).toBe(true);
  });
});
