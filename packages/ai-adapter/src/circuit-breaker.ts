export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitBreakerOptions {
  /** 連續失敗達此門檻後 open（>=1） */
  failureThreshold: number;
  /** open 後冷卻多久（ms）才轉 half-open */
  cooldownMs: number;
  /** 可注入時鐘，方便測試 */
  nowFn?: () => number;
}

/**
 * 熔斷器：closed →（連續失敗達門檻）→ open →（冷卻期滿）→ half-open
 * half-open 期間允許試探請求；成功回 closed 並清零，失敗立即回 open 並重新計時。
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;
  private failures = 0;
  private openedAt: number | null = null;
  private halfOpen = false;

  constructor(opts: CircuitBreakerOptions) {
    this.failureThreshold = Math.max(1, Math.floor(opts.failureThreshold) || 1);
    this.cooldownMs = Math.max(0, opts.cooldownMs || 0);
    this.nowFn = opts.nowFn ?? Date.now;
  }

  get state(): CircuitState {
    if (this.openedAt === null) return "closed";
    if (this.halfOpen) return "half-open";
    if (this.nowFn() - this.openedAt >= this.cooldownMs) {
      this.halfOpen = true;
      return "half-open";
    }
    return "open";
  }

  /** 連續失敗次數（成功後清零） */
  get failureCount(): number {
    return this.failures;
  }

  canExecute(): boolean {
    return this.state !== "open";
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
    this.halfOpen = false;
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.halfOpen || this.failures >= this.failureThreshold) {
      this.openedAt = this.nowFn();
      this.halfOpen = false;
    }
  }
}
