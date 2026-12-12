/**
 * Sliding-window rate limiter keyed by client IP.
 *
 * In-memory, so each serverless instance keeps its own window. That's a
 * deliberate trade-off for a demo: zero infrastructure, and it still stops a
 * single client from draining the API key. Swap in Redis/Upstash for strict
 * global limits.
 */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  check(key: string, now = Date.now()): { ok: boolean; remaining: number; retryAfterMs: number } {
    const windowStart = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > windowStart);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return { ok: false, remaining: 0, retryAfterMs: recent[0] + this.windowMs - now };
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 5000) this.prune(now);
    return { ok: true, remaining: this.limit - recent.length, retryAfterMs: 0 };
  }

  private prune(now: number) {
    for (const [key, times] of this.hits) {
      if (!times.some((t) => t > now - this.windowMs)) this.hits.delete(key);
    }
  }
}

export function clientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return headers.get("x-real-ip") ?? "unknown";
}

export const MAX_IDEA_LENGTH = 280;
export const MIN_IDEA_LENGTH = 8;

// Shared limiters (module scope = per serverless instance).
export const runLimiter = new RateLimiter(5, 10 * 60 * 1000);
export const deployLimiter = new RateLimiter(3, 60 * 60 * 1000);
