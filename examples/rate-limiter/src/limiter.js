/**
 * In-memory sliding-window rate limiter.
 */
export class SlidingWindowLimiter {
  constructor({ maxRequests, windowMs }) {
    if (!Number.isInteger(maxRequests) || maxRequests <= 0) {
      throw new RangeError("maxRequests must be a positive integer");
    }
    if (!Number.isInteger(windowMs) || windowMs <= 0) {
      throw new RangeError("windowMs must be a positive integer");
    }

    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  /**
   * Evaluates whether a request for `key` at `now` (epoch ms) is allowed.
   */
  consume(key, now = Date.now()) {
    const windowStart = now - this.windowMs;
    const timestamps = this.buckets.get(key) ?? [];

    const active = timestamps.filter((ts) => ts >= windowStart);

    if (active.length > this.maxRequests) {
      this.buckets.set(key, active);
      const retryAfterMs = active[0] + this.windowMs - now;
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(1, retryAfterMs),
      };
    }

    active.push(now);
    this.buckets.set(key, active);

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterMs: 0,
    };
  }

  /**
   * Removes buckets whose entries have all fallen outside the active window.
   */
  prune(now = Date.now()) {
    const windowStart = now - this.windowMs;
    let removed = 0;

    for (const [key, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > windowStart);
      if (active.length === 0) {
        this.buckets.delete(key);
        removed += 1;
      } else {
        this.buckets.set(key, active);
      }
    }

    return removed;
  }
}
