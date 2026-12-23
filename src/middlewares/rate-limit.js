import { ServiceError } from '../shared/errors/service-error.js';
import { securityLogger } from '../shared/utils/security-logger.js';

/**
 * Store em memória para desenvolvimento e testes automatizados.
 * Em implantação serverless (Vercel), injetar um store compartilhado e atômico.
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
