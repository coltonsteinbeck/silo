interface RateLimitEntry {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private store = new Map<string, RateLimitEntry>();
  private windowMs: number;
  private maxRequests: number;

  constructor(maxRequests: number, windowMs: number = 60000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;

    setInterval(() => this.cleanup(), windowMs).unref();
  }

  hasCapacity(key: string): boolean {
    return this.evaluate(key, this.maxRequests, false).allowed;
  }

  check(key: string, maxRequests = this.maxRequests) {
    return this.evaluate(key, maxRequests, true);
  }

  private evaluate(key: string, maxRequests: number, consume: boolean) {
    const now = Date.now();
    if (!Number.isFinite(maxRequests) || maxRequests < 1) {
      return { allowed: false, remaining: 0, resetAt: now + this.windowMs };
    }
    let entry = this.store.get(key);
    if (!entry || now > entry.resetAt) entry = { count: 0, resetAt: now + this.windowMs };
    if (entry.count >= maxRequests) return { allowed: false, remaining: 0, resetAt: entry.resetAt };
    if (consume) {
      entry.count++;
      this.store.set(key, entry);
    }
    return { allowed: true, remaining: maxRequests - entry.count, resetAt: entry.resetAt };
  }

  reset(key: string) {
    this.store.delete(key);
  }

  private cleanup() {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (now > entry.resetAt) {
        this.store.delete(key);
      }
    }
  }
}
