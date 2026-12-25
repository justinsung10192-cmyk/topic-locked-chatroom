import type { ReviewedMessage, ScoreBreakdown } from "@tlc/shared";

/**
 * 離題分數重算（純函數，可重放/翻案重算）：
 * 滑動視窗內訊息依 severity 加權（越新權重越高）+ 時間衰減（半衰期）
 * + 連續切題降分獎勵 + 硬違規權重（衰減），clamp 0-100，>=100 應踢人冷卻。
 * pending 訊息以 provisionalSeverity（或 severity）乘 pendingFactor 折算計入。
 */

export interface ScoreConfig {
  /** 滑動視窗長度（ms），預設近 15 分鐘 */
  windowMs: number;
  /** 最多計入最近 N 則訊息 */
  maxMessages: number;
  /** 時間衰減半衰期（ms） */
  halfLifeMs: number;
  /** 單則 severity=100 訊息的最高貢獻分數（乘新近權重與衰減前） */
  perMessageMaxPoints: number;
  /** pending 訊息折算比例（預設折半） */
  pendingFactor: number;
  /** 連續切題每多一則的降分（自第 2 則起算） */
  streakBonusPerMessage: number;
  /** 連續切題降分上限 */
  maxStreakBonus: number;
  /** 每筆硬違規權重（乘衰減前） */
  hardViolationWeight: number;
}

export const DEFAULT_SCORE_CONFIG: ScoreConfig = {
  windowMs: 15 * 60 * 1000,
  maxMessages: 40,
  halfLifeMs: 20 * 60 * 1000,
  perMessageMaxPoints: 30,
  pendingFactor: 0.5,
  streakBonusPerMessage: 5,
  maxStreakBonus: 20,
  hardViolationWeight: 35,
};

/** ReviewedMessage 可附帶快篩暫定嚴重度，供 pending 折算。 */
export type ScoreMessage = ReviewedMessage & {
  provisionalSeverity?: number | null;
};

export interface RecomputeScoreInput {
  messages: ScoreMessage[];
  hardViolations: { at: number; kind: string }[];
  now: number;
  config?: Partial<ScoreConfig>;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round2 = (v: number) => Math.round(v * 100) / 100;

export function recomputeScore(input: RecomputeScoreInput): ScoreBreakdown {
  const cfg: ScoreConfig = { ...DEFAULT_SCORE_CONFIG, ...(input.config ?? {}) };
  cfg.windowMs = Math.max(1, cfg.windowMs);
  cfg.maxMessages = Math.max(1, Math.floor(cfg.maxMessages));
  cfg.halfLifeMs = Math.max(1, cfg.halfLifeMs);
  cfg.pendingFactor = clamp(cfg.pendingFactor, 0, 1);
  const now = input.now;
  const decayOf = (at: number) => {
    const age = Math.max(0, now - at);
    return Math.pow(0.5, age / cfg.halfLifeMs);
  };

  const sorted = [...(input.messages ?? [])].sort((a, b) => a.at - b.at);
  const windowed = sorted
    .filter((m) => now - m.at <= cfg.windowMs)
    .slice(-cfg.maxMessages);

  let baseFromMessages = 0;
  let decayWeightedSum = 0;
  let decayWeightTotal = 0;
  const n = windowed.length;
  windowed.forEach((m, i) => {
    let effectiveSeverity: number;
    if (m.verdict === "on_topic") {
      effectiveSeverity = 0;
    } else if (m.verdict === "pending") {
      const provisional = m.provisionalSeverity ?? m.severity ?? 0;
      effectiveSeverity = clamp(provisional, 0, 100) * cfg.pendingFactor;
    } else {
      effectiveSeverity = clamp(m.severity ?? 0, 0, 100);
    }
    if (effectiveSeverity <= 0) return;
    // 越新權重越高：最舊 0.6 -> 最新 1.0
    const recencyWeight = n <= 1 ? 1 : 0.6 + 0.4 * (i / (n - 1));
    const decay = decayOf(m.at);
    const points =
      (effectiveSeverity / 100) * cfg.perMessageMaxPoints * recencyWeight * decay;
    baseFromMessages += points;
    decayWeightedSum += decay * points;
    decayWeightTotal += points;
  });

  // 連續切題：由最新往回數連續 on_topic，自第 2 則起降分
  let streak = 0;
  for (let i = windowed.length - 1; i >= 0; i--) {
    if (windowed[i]!.verdict === "on_topic") streak++;
    else break;
  }
  const onTopicStreakBonus =
    streak >= 2
      ? Math.min(cfg.maxStreakBonus, (streak - 1) * cfg.streakBonusPerMessage)
      : 0;

  let hardViolationPenalty = 0;
  for (const hv of input.hardViolations ?? []) {
    if (now - hv.at > cfg.windowMs) continue;
    const decay = decayOf(hv.at);
    const points = cfg.hardViolationWeight * decay;
    hardViolationPenalty += points;
    decayWeightedSum += decay * points;
    decayWeightTotal += points;
  }

  const raw = baseFromMessages + hardViolationPenalty - onTopicStreakBonus;
  const score = Math.round(clamp(raw, 0, 100));
  return {
    score,
    baseFromMessages: round2(baseFromMessages),
    hardViolationPenalty: round2(hardViolationPenalty),
    onTopicStreakBonus: round2(onTopicStreakBonus),
    decayFactor: decayWeightTotal > 0 ? round2(decayWeightedSum / decayWeightTotal) : 1,
    shouldKick: score >= 100,
  };
}
