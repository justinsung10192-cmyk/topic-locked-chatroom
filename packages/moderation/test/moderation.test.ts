import { describe, it, expect, vi } from "vitest";
import type { KeywordSet, ReviewedMessage } from "@tlc/shared";
import {
  screenMessage,
  recomputeScore,
  DEFAULT_SCORE_CONFIG,
  createKickGuard,
  KICK_LUA,
  assessRisk,
} from "../src/index.js";

const KW: KeywordSet = {
  onTopicKeywords: ["棒球", "全壘打", "投手"],
  offTopicKeywords: ["比特幣", "股票", "政治"],
  scopeSummary: "只聊棒球",
};

describe("screenMessage", () => {
  it("命中 on 不疑似離題", () => {
    const r = screenMessage("今天投手投出全壘打的對決太精彩了", KW);
    expect(r.suspectedOffTopic).toBe(false);
    expect(r.matchedOnTopic).toContain("投手");
    expect(r.provisionalSeverity).toBe(0);
  });

  it("只命中 off 疑似離題且暫定分數 >0", () => {
    const r = screenMessage("比特幣跟股票最近漲好多，政治也影響市場", KW);
    expect(r.suspectedOffTopic).toBe(true);
    expect(r.matchedOffTopic).toHaveLength(3);
    expect(r.provisionalSeverity).toBeGreaterThan(50);
  });

  it("off 命中數 > on 才疑似；on 不少於 off 不疑似", () => {
    expect(screenMessage("棒球比賽聊到股票跟政治", KW).suspectedOffTopic).toBe(true);
    const mixed = screenMessage("棒球投手表現跟股票一樣起伏", KW);
    expect(mixed.suspectedOffTopic).toBe(false);
    expect(mixed.provisionalSeverity).toBeLessThan(30);
  });

  it("拆字命中（compact 比對）", () => {
    expect(screenMessage("比 特 幣 又 漲 了 耶", KW).suspectedOffTopic).toBe(true);
    expect(screenMessage("棒 球 比 賽 好 看", KW).matchedOnTopic).toContain("棒球");
  });

  it("未命中任何關鍵字不疑似", () => {
    const r = screenMessage("今天天氣真好適合出門散步", KW);
    expect(r.suspectedOffTopic).toBe(false);
    expect(r.provisionalSeverity).toBe(0);
  });

  it("短訊息不判離題", () => {
    for (const s of ["好", "哈哈", "嗯嗯嗯"]) {
      const r = screenMessage(s, KW);
      expect(r.suspectedOffTopic).toBe(false);
      expect(r.provisionalSeverity).toBe(0);
    }
    // 即使含 off 關鍵字，3 字以內不判
    expect(screenMessage("比特幣", KW).suspectedOffTopic).toBe(false);
  });
});

const NOW = 1_700_000_000_000;
const msg = (
  id: string,
  at: number,
  severity: number | null,
  verdict: ReviewedMessage["verdict"],
): ReviewedMessage => ({ id, userId: "u1", at, severity, verdict });

describe("recomputeScore", () => {
  it("無訊息無違規分數 0、不踢", () => {
    const r = recomputeScore({ messages: [], hardViolations: [], now: NOW });
    expect(r.score).toBe(0);
    expect(r.shouldKick).toBe(false);
  });

  it("多則高嚴重度離題累積至踢人門檻，clamp 100", () => {
    const messages = Array.from({ length: 8 }, (_, i) =>
      msg(`m${i}`, NOW - (8 - i) * 1000, 100, "off_topic"),
    );
    const r = recomputeScore({ messages, hardViolations: [], now: NOW });
    expect(r.score).toBe(100);
    expect(r.shouldKick).toBe(true);
    expect(r.baseFromMessages).toBeGreaterThan(100);
  });

  it("時間衰減：舊離題分數隨時間下降", () => {
    const messages = [msg("m1", NOW, 100, "off_topic"), msg("m2", NOW, 100, "off_topic")];
    const fresh = recomputeScore({ messages, hardViolations: [], now: NOW });
    const later = recomputeScore({
      messages,
      hardViolations: [],
      now: NOW + 10 * 60 * 1000,
    });
    expect(later.score).toBeLessThan(fresh.score);
    expect(later.decayFactor).toBeLessThan(fresh.decayFactor);
    // 超出滑動視窗後歸零
    const expired = recomputeScore({
      messages,
      hardViolations: [],
      now: NOW + DEFAULT_SCORE_CONFIG.windowMs + 1000,
    });
    expect(expired.score).toBe(0);
  });

  it("翻案重算：severity 改 0 / verdict 改 on_topic 後分數下降", () => {
    const before = [
      msg("m1", NOW - 2000, 90, "off_topic"),
      msg("m2", NOW - 1000, 90, "off_topic"),
    ];
    const after = [
      msg("m1", NOW - 2000, 0, "on_topic"),
      msg("m2", NOW - 1000, 0, "on_topic"),
    ];
    const rBefore = recomputeScore({ messages: before, hardViolations: [], now: NOW });
    const rAfter = recomputeScore({ messages: after, hardViolations: [], now: NOW });
    expect(rBefore.score).toBeGreaterThan(0);
    expect(rAfter.score).toBeLessThan(rBefore.score);
    expect(rAfter.score).toBe(0);
  });

  it("連續切題降分獎勵", () => {
    const base = [
      msg("m1", NOW - 5000, 100, "off_topic"),
      msg("m2", NOW - 4000, 100, "off_topic"),
    ];
    const withStreak = [
      ...base,
      msg("m3", NOW - 3000, 0, "on_topic"),
      msg("m4", NOW - 2000, 0, "on_topic"),
      msg("m5", NOW - 1000, 0, "on_topic"),
    ];
    const rBase = recomputeScore({ messages: base, hardViolations: [], now: NOW });
    const rStreak = recomputeScore({ messages: withStreak, hardViolations: [], now: NOW });
    expect(rStreak.onTopicStreakBonus).toBeGreaterThan(0);
    expect(rStreak.score).toBeLessThan(rBase.score);
  });

  it("硬違規加權且衰減", () => {
    const none = recomputeScore({ messages: [], hardViolations: [], now: NOW });
    const one = recomputeScore({
      messages: [],
      hardViolations: [{ at: NOW, kind: "url" }],
      now: NOW,
    });
    const old = recomputeScore({
      messages: [],
      hardViolations: [{ at: NOW - 10 * 60 * 1000, kind: "url" }],
      now: NOW,
    });
    expect(one.hardViolationPenalty).toBe(DEFAULT_SCORE_CONFIG.hardViolationWeight);
    expect(one.score).toBeGreaterThan(none.score);
    expect(old.hardViolationPenalty).toBeLessThan(one.hardViolationPenalty);
    const three = recomputeScore({
      messages: [],
      hardViolations: [
        { at: NOW, kind: "url" },
        { at: NOW, kind: "contact" },
        { at: NOW, kind: "phone" },
      ],
      now: NOW,
    });
    expect(three.score).toBe(100);
    expect(three.shouldKick).toBe(true);
  });

  it("pending 以 provisionalSeverity 折半計入（參數可調）", () => {
    const pending = [
      { ...msg("m1", NOW, null, "pending"), provisionalSeverity: 100 },
    ];
    const r = recomputeScore({ messages: pending, hardViolations: [], now: NOW });
    const confirmed = recomputeScore({
      messages: [msg("m1", NOW, 100, "off_topic")],
      hardViolations: [],
      now: NOW,
    });
    expect(r.score).toBeGreaterThan(0);
    expect(r.score).toBeLessThan(confirmed.score);
    const full = recomputeScore({
      messages: pending,
      hardViolations: [],
      now: NOW,
      config: { pendingFactor: 1 },
    });
    expect(full.score).toBe(confirmed.score);
  });

  it("越新訊息權重越高", () => {
    const oldSevere = recomputeScore({
      messages: [msg("m1", NOW - 1000, 100, "off_topic"), msg("m2", NOW, 0, "off_topic")],
      hardViolations: [],
      now: NOW,
    });
    const newSevere = recomputeScore({
      messages: [msg("m1", NOW - 1000, 0, "off_topic"), msg("m2", NOW, 100, "off_topic")],
      hardViolations: [],
      now: NOW,
    });
    expect(newSevere.baseFromMessages).toBeGreaterThan(oldSevere.baseFromMessages);
  });
});

describe("createKickGuard", () => {
  it("併發重複踢人只有一次成功（in-memory 原子）", async () => {
    const guard = createKickGuard(null);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => guard.tryKick("room1", "user:u1", 1800)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const cooling = await guard.isCoolingDown("room1", "user:u1");
    expect(cooling.cooling).toBe(true);
    expect(cooling.until).toBeGreaterThan(Date.now());
    // 不同房間/不同 subject 不受影響
    expect(await guard.tryKick("room2", "user:u1", 1800)).toBe(true);
    expect(await guard.tryKick("room1", "ip:abc123", 1800)).toBe(true);
  });

  it("冷卻到期後可再踢；setCooldown 生效", async () => {
    let now = 1_000_000;
    const guard = createKickGuard(null, { now: () => now });
    expect(await guard.tryKick("r", "fp:xyz", 60)).toBe(true);
    expect(await guard.tryKick("r", "fp:xyz", 60)).toBe(false);
    now += 61_000;
    expect((await guard.isCoolingDown("r", "fp:xyz")).cooling).toBe(false);
    expect(await guard.tryKick("r", "fp:xyz", 60)).toBe(true);

    await guard.setCooldown("r", "user:u2", 120);
    expect((await guard.isCoolingDown("r", "user:u2")).cooling).toBe(true);
    expect(await guard.tryKick("r", "user:u2", 60)).toBe(false);
  });

  it("redis 路徑使用 KICK_LUA（SET NX PX）", async () => {
    const evalFn = vi.fn(async () => 1);
    const guard = createKickGuard({ eval: evalFn });
    expect(await guard.tryKick("room1", "user:u1", 1800)).toBe(true);
    expect(evalFn).toHaveBeenCalledWith(
      KICK_LUA,
      1,
      expect.stringContaining("tlc:cooldown:room1:"),
      expect.any(Number),
      1800000,
    );
    expect(KICK_LUA).toContain("SET");
    expect(KICK_LUA).toContain("NX");
    expect(KICK_LUA).toContain("PX");
  });
});

describe("assessRisk", () => {
  it("user 冷卻 block", () => {
    expect(
      assessRisk({ userCooldown: true, ipCooldown: false, fingerprintCooldown: false }).action,
    ).toBe("block");
  });

  it("ip+fp 同時冷卻 block（換帳號同裝置）", () => {
    expect(
      assessRisk({ userCooldown: false, ipCooldown: true, fingerprintCooldown: true }).action,
    ).toBe("block");
  });

  it("僅 ip 冷卻（共享 IP）challenge 不 block", () => {
    const r = assessRisk({
      userCooldown: false,
      ipCooldown: true,
      fingerprintCooldown: false,
      sharedIpSignal: true,
    });
    expect(r.action).toBe("challenge");
    expect(
      assessRisk({ userCooldown: false, ipCooldown: true, fingerprintCooldown: false }).action,
    ).toBe("challenge");
  });

  it("僅 fp 冷卻 challenge；皆無 allow", () => {
    expect(
      assessRisk({ userCooldown: false, ipCooldown: false, fingerprintCooldown: true }).action,
    ).toBe("challenge");
    const ok = assessRisk({
      userCooldown: false,
      ipCooldown: false,
      fingerprintCooldown: false,
    });
    expect(ok.action).toBe("allow");
    expect(ok.score).toBe(0);
  });
});
