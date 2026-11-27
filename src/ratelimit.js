/**
 * Shared call policy for every auxiliary model call: rate limit, exponential
 * backoff, timeout, and a typed degradation signal.
 *
 * The scheduler and the reading layer both go through this, so a rate-limited
 * provider suspends work instead of blocking the main turn.
 */

export class RateLimitError extends Error {
  constructor(message = 'rate limited', { retryAfterMs = null } = {}) {
    super(message);
    this.name = 'RateLimitError';
    this.code = 'rate_limited';
    this.retryAfterMs = retryAfterMs;
  }
}

export class TimeoutError extends Error {
  constructor(message = 'aux call timed out') {
    super(message);
    this.name = 'TimeoutError';
    this.code = 'timeout';
  }
}

/** Token bucket: `burst` immediate calls, refilling at `rpm/60` per second. */
export function createRateLimiter({ rpm = 6, burst = 3 } = {}, now = () => Date.now()) {
  const capacity = Math.max(1, Number(burst) || 1);
  const perMs = Math.max(1, Number(rpm) || 1) / 60_000;
  let tokens = capacity;
  let last = now();

  return {
    state() {
      return { tokens, capacity, rpm, perMs };
    },
    /** Consume one token if available; otherwise report how long to wait. */
    take() {
      const current = now();
      const elapsed = Math.max(0, current - last);
      last = current;
      tokens = Math.min(capacity, tokens + elapsed * perMs);
      if (tokens >= 1) {
        tokens -= 1;
        return { ok: true, waitMs: 0 };
      }
      const waitMs = Math.ceil((1 - tokens) / perMs);
      return { ok: false, waitMs };
    },
    reset() {
      tokens = capacity;
      last = now();
    },
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jittered(baseMs, jitter, random) {
  const spread = baseMs * Math.max(0, Math.min(1, jitter));
  return baseMs + Math.round((random() * 2 - 1) * spread);
}

/**
 * Run `fn` under the configured policy.
 *
 * @returns {{ok:true,value:any,attempts:number}|{ok:false,degraded:'rate_limited'|'timeout'|'failed',error:Error,attempts:number,retryAfterMs?:number}}
 */
export async function runWithPolicy(fn, options = {}) {
  const {
    limiter,
    retry = { max: 2, baseMs: 800, jitter: 0.3 },
    timeoutMs = 25_000,
    now = () => Date.now(),
    sleepFn = sleep,
    random = Math.random,
    onAttempt = () => {},
  } = options;

  const maxAttempts = Math.max(0, Number(retry.max) || 0) + 1;
  let attempts = 0;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    attempts += 1;
    if (limiter) {
      const gate = limiter.take();
      if (!gate.ok) {
        return {
          ok: false,
          degraded: 'rate_limited',
          error: new RateLimitError('local rate limit', { retryAfterMs: gate.waitMs }),
          attempts,
          retryAfterMs: gate.waitMs,
        };
      }
    }
    try {
      onAttempt(attempts);
      const value = await withTimeout(fn({ attempt: attempts }), timeoutMs, now);
      return { ok: true, value, attempts };
    } catch (error) {
      lastError = error;
      if (error?.code === 'timeout') {
        return { ok: false, degraded: 'timeout', error, attempts };
      }
      if (error?.code === 'rate_limited' || error?.status === 429) {
        const retryAfterMs = Number(error?.retryAfterMs ?? retry.baseMs) || retry.baseMs;
        return { ok: false, degraded: 'rate_limited', error, attempts, retryAfterMs };
      }
      if (attempt >= maxAttempts - 1) break;
      const delay = jittered(Number(retry.baseMs) * 2 ** attempt, retry.jitter, random);
      await sleepFn(delay);
    }
  }
  return { ok: false, degraded: 'failed', error: lastError ?? new Error('unknown failure'), attempts };
}

function withTimeout(promise, timeoutMs, now) {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError()), timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
