interface IWindow {
  startedAt: number;
  count: number;
}

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Open endpoints (anyone can start an exam) need a per-IP limit so one machine can't fill memory or
 * burn CPU. Stock Caddy has no rate limiting, and this is small enough to write ourselves.
 */
export class IpRateLimit {
  private readonly windows = new Map<string, IWindow>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Counts one request from this IP and says whether it is still within the limit. */
  take(ip: string): RateLimitResult {
    const now = Date.now();
    const current = this.windows.get(ip);
    const isNewWindow = current === undefined || now - current.startedAt >= this.windowMs;
    if (isNewWindow) {
      this.windows.set(ip, { startedAt: now, count: 1 });
      return { allowed: true };
    }

    if (current.count >= this.limit) {
      const msUntilReset = current.startedAt + this.windowMs - now;
      return { allowed: false, retryAfterSeconds: Math.ceil(msUntilReset / 1000) };
    }

    current.count++;
    return { allowed: true };
  }

  /** Without this, every IP ever seen would stay in memory. */
  deleteOldWindows(): void {
    const now = Date.now();
    for (const [ip, window] of this.windows) {
      if (now - window.startedAt >= this.windowMs) {
        this.windows.delete(ip);
      }
    }
  }
}
