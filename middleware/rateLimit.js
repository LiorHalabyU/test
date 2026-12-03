const createRateLimiter = ({ windowMs, maxRequests, message }) => {
  const hits = new Map();

  // Periodic cleanup to prevent unbounded memory growth
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const active = timestamps.filter((t) => t > cutoff);
      if (active.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, active);
      }
    }
  }, Math.max(windowMs, 60000));
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  return (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - windowMs;

    const existing = hits.get(key) || [];
    const active = existing.filter((t) => t > cutoff);

    if (active.length >= maxRequests) {
      const retryAfterSec = Math.ceil((active[0] + windowMs - now) / 1000);
      res.set('Retry-After', String(Math.max(1, retryAfterSec)));
      return res.status(429).json({
        success: false,
        message: message || 'Too many requests. Please try again shortly.'
      });
    }

    active.push(now);
    hits.set(key, active);
    next();
  };
};

const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 25,
  message: 'Too many authentication attempts. Please try again in a few minutes.'
});

const apiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 180,
  message: 'Rate limit exceeded. Please slow down.'
});

module.exports = {
  createRateLimiter,
  authRateLimiter,
  apiRateLimiter
};
