/**
 * 進房風險評估：
 * - user 冷卻 -> block
 * - ip + fp 同時冷卻（同裝置換帳號）-> block
 * - 僅 ip 冷卻（可能是共享 IP：學校/公司 NAT）-> challenge（Turnstile 升級），不得 block
 * - 僅 fp 冷卻 -> challenge
 * - 皆無 -> allow
 */
export interface AssessRiskInput {
  userCooldown: boolean;
  ipCooldown: boolean;
  fingerprintCooldown: boolean;
  sharedIpSignal?: boolean;
}

export interface AssessRiskResult {
  action: "allow" | "challenge" | "block";
  score: number;
}

export function assessRisk(input: AssessRiskInput): AssessRiskResult {
  if (input.userCooldown) return { action: "block", score: 100 };
  if (input.ipCooldown && input.fingerprintCooldown) {
    return { action: "block", score: 90 };
  }
  if (input.ipCooldown) {
    return { action: "challenge", score: input.sharedIpSignal ? 40 : 50 };
  }
  if (input.fingerprintCooldown) {
    return { action: "challenge", score: 60 };
  }
  return { action: "allow", score: 0 };
}
