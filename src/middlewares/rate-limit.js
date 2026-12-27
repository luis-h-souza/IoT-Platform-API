import { env as defaultEnv } from '../config/env.js';
import { ServiceError } from '../shared/errors/service-error.js';
import { securityLogger } from '../shared/utils/security-logger.js';

const UPSTASH_FIXED_WINDOW_LUA = `
local key = KEYS[1]
local window_ms = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
local current = redis.call('INCR', key)
if current == 1 then
  redis.call('PEXPIRE', key, window_ms)
end
local ttl = redis.call('PTTL', key)
if ttl < 0 then
  redis.call('PEXPIRE', key, window_ms)
  ttl = window_ms
end
if current > max then
  return {0, 0, ttl}
end
return {1, max - current, ttl}
`.trim();

/**
 * Store em memória para desenvolvimento e testes automatizados.
 */
export function createMemoryRateLimitStore({ now = () => Date.now() } = {}) {
  const buckets = new Map();

  return Object.freeze({
    async consume(key, { windowMs, max }) {
      const currentTime = now();
      const existing = buckets.get(key);

      if (!existing || existing.resetAt <= currentTime) {
        const entry = { count: 1, resetAt: currentTime + windowMs };
        buckets.set(key, entry);
        return {
          allowed: true,
          remaining: Math.max(0, max - 1),
          resetAt: entry.resetAt
        };
      }

      if (existing.count >= max) {
        return {
          allowed: false,
          remaining: 0,
          resetAt: existing.resetAt
        };
      }

      existing.count += 1;
      return {
        allowed: true,
        remaining: Math.max(0, max - existing.count),
        resetAt: existing.resetAt
      };
    }
  });
}

/**
 * Store compartilhado e atômico via Upstash Redis REST (fetch nativo + Lua EVAL).
 */
export function createUpstashRateLimitStore({
  url,
  token,
  prefix = 'iot:rl',
  timeoutMs = 3_000,
  fetchImpl = fetch,
  logger = securityLogger,
  now = () => Date.now()
}) {
  if (typeof url !== 'string' || !url.trim() || typeof token !== 'string' || !token.trim()) {
    throw new TypeError('UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN devem ser fornecidos.');
  }

  const endpoint = url.trim().replace(/\/+$/, '');
  const bearerToken = token.trim();

  return Object.freeze({
    async consume(key, { windowMs, max }) {
      let response;
      let payload;

      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${bearerToken}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify([
            'EVAL',
            UPSTASH_FIXED_WINDOW_LUA,
            '1',
            `${prefix}:${key}`,
            String(windowMs),
            String(max)
          ]),
          signal: AbortSignal.timeout(timeoutMs)
        });

        payload = await response.json();
      } catch (error) {
        logger.error('rate_limiter_store_error', {
          errorName: error?.name ?? 'Error'
        });
        throw new ServiceError(
          'RATE_LIMITER_UNAVAILABLE',
          'Serviço de limitação de taxa indisponível.',
          503
        );
      }

      if (!response.ok || payload?.error || !Array.isArray(payload?.result) || payload.result.length < 3) {
        logger.error('rate_limiter_store_error', {
          httpStatus: response?.status,
          hasStoreError: Boolean(payload?.error)
        });
        throw new ServiceError(
          'RATE_LIMITER_UNAVAILABLE',
          'Serviço de limitação de taxa indisponível.',
          503
        );
      }

      const [allowedFlag, remaining, ttlMs] = payload.result;
      return {
        allowed: Number(allowedFlag) === 1,
        remaining: Math.max(0, Number(remaining)),
        resetAt: now() + Math.max(0, Number(ttlMs))
      };
    }
  });
}

export function resolveRateLimitStore({
  env = defaultEnv,
  rateLimitStore,
  now = () => Date.now()
} = {}) {
  if (rateLimitStore) {
    return rateLimitStore;
  }

  if (env.NODE_ENV === 'test') {
    return createMemoryRateLimitStore({ now });
  }

  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    return createUpstashRateLimitStore({
      url: env.UPSTASH_REDIS_REST_URL,
      token: env.UPSTASH_REDIS_REST_TOKEN,
      now
    });
  }

  if (env.NODE_ENV === 'production') {
    throw new Error(
      'Rate limiting compartilhado obrigatório em production: configure UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN.'
    );
  }

  return createMemoryRateLimitStore({ now });
}

export function createRateLimiter({
  store = createMemoryRateLimitStore(),
  logger = securityLogger,
  now = () => Date.now()
} = {}) {
  if (!store || typeof store.consume !== 'function') {
    throw new TypeError('Um store de rate limit com consume(key, policy) deve ser fornecido.');
  }

  return function limitBy({ category, windowMs, max, keyGenerator }) {
    return async (req, res, next) => {
      try {
        const key = keyGenerator(req);
        if (!key) {
          throw new Error(`Chave de rate limit ausente para ${category}.`);
        }

        const result = await store.consume(`${category}:${key}`, { windowMs, max });
        res.setHeader('X-RateLimit-Limit', String(max));
        res.setHeader('X-RateLimit-Remaining', String(result.remaining));

        if (!result.allowed) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((result.resetAt - now()) / 1000)
          );
          res.setHeader('Retry-After', String(retryAfterSeconds));

          logger.warn('rate_limit_exceeded', {
            category,
            key,
            requestId: req.requestId
          });

          throw new ServiceError(
            'RATE_LIMIT_EXCEEDED',
            'Limite de requisições excedido. Tente novamente em instantes.',
            429
          );
        }

        next();
      } catch (error) {
        next(error);
      }
    };
  };
}
