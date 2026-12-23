import assert from 'node:assert/strict';
import test from 'node:test';
import vercelApp from '../../api/index.js';
import { createApp } from '../../src/app.js';
import {
  createUpstashRateLimitStore,
  resolveRateLimitStore
} from '../../src/middlewares/rate-limit.js';

test('Upstash rate limit store executes atomic Lua EVAL via REST and maps result', async () => {
  const requests = [];
  let fixedNow = 1_700_000_000_000;

  const store = createUpstashRateLimitStore({
    url: 'https://demo.upstash.io/',
    token: 'upstash-token-secret',
    now: () => fixedNow,
    fetchImpl: async (url, options) => {
      requests.push({ url, options, body: JSON.parse(options.body) });
      return {
        ok: true,
        status: 200,
        async json() {
          return { result: [1, 29, 45_000] };
        }
      };
    }
  });

  const allowedResult = await store.consume('enrollment:127.0.0.1', {
    windowMs: 60_000,
    max: 30
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://demo.upstash.io');
  assert.equal(requests[0].options.headers.authorization, 'Bearer upstash-token-secret');
  assert.equal(requests[0].body[0], 'EVAL');
  assert.equal(requests[0].body[2], '1');
  assert.equal(requests[0].body[3], 'iot:rl:enrollment:127.0.0.1');
  assert.equal(requests[0].body[4], '60000');
  assert.equal(requests[0].body[5], '30');

  assert.deepEqual(allowedResult, {
    allowed: true,
    remaining: 29,
    resetAt: fixedNow + 45_000
  });

  const blockedStore = createUpstashRateLimitStore({
    url: 'https://demo.upstash.io',
    token: 'upstash-token-secret',
    now: () => fixedNow,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { result: [0, 0, 12_000] };
      }
    })
  });

  const blockedResult = await blockedStore.consume('sgm:cred-1', {
    windowMs: 60_000,
    max: 300
  });
  assert.deepEqual(blockedResult, {
    allowed: false,
    remaining: 0,
    resetAt: fixedNow + 12_000
  });
});

test('Upstash rate limit store fails safely with 503 without leaking token on errors', async () => {
  const logs = [];
  const token = 'upstash-secret-must-not-leak';

  const failingStore = createUpstashRateLimitStore({
    url: 'https://demo.upstash.io',
    token,
    logger: { error: (event, meta) => logs.push({ event, meta }) },
    fetchImpl: async () => {
      throw new Error(`network failure contacting ${token}`);
    }
  });

  await assert.rejects(failingStore.consume('device:cred-1', { windowMs: 60_000, max: 10 }), {
    code: 'RATE_LIMITER_UNAVAILABLE',
    statusCode: 503
  });
  assert.equal(JSON.stringify(logs).includes(token), false);
});

test('resolveRateLimitStore and createApp fail fast in production when Upstash config is missing', () => {
  assert.throws(
    () => resolveRateLimitStore({ env: { NODE_ENV: 'production' } }),
    /UPSTASH_REDIS_REST_URL/
  );
  assert.throws(() => createApp({ env: { NODE_ENV: 'production' } }), /UPSTASH_REDIS_REST_URL/);

  const prodStore = resolveRateLimitStore({
    env: {
      NODE_ENV: 'production',
      UPSTASH_REDIS_REST_URL: 'https://prod.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'prod-token'
    }
  });
  assert.equal(typeof prodStore.consume, 'function');

  const devStore = resolveRateLimitStore({ env: { NODE_ENV: 'development' } });
  assert.equal(typeof devStore.consume, 'function');
  assert.equal(typeof vercelApp, 'function');
});
