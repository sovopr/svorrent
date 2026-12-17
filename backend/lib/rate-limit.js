// Zero-dependency fallback sliding-window rate limiter used only if an older
// installed app bundle integrates new code before express-rate-limit is installed.
export function createFallbackRateLimiter({ windowMs = 60_000, limit = 60, max } = {}) {
  const cap = Number.isFinite(Number(limit)) ? Number(limit) : Number(max) || 60;
  const buckets = new Map();

  return function fallbackRateLimit(req, res, next) {
    const key = req.ip || req.socket?.remoteAddress || 'local';
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
      if (buckets.size > 500) {
        for (const [k, v] of buckets) {
          if (now >= v.resetAt) buckets.delete(k);
        }
      }
    }
    entry.count += 1;
    if (entry.count > cap) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.set('Retry-After', String(retrySec));
      return res.status(429).json({ error: 'Too many requests, please try again shortly.' });
    }
    return next();
  };
}
