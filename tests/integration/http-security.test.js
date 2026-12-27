import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { ServiceClientStatus } from '../../src/generated/prisma/enums.ts';
import { createApp } from '../../src/app.js';
import { createMemoryRateLimitStore } from '../../src/middlewares/rate-limit.js';
import { SGM_SCOPES } from '../../src/modules/security/scopes.js';
import { generateOpaqueSecret, hashSecret } from '../../src/shared/utils/crypto.js';

const clientUuid = '11111111-1111-4111-8111-111111111111';
const credentialUuid = '22222222-2222-4222-8222-222222222222';
const storeUuid = '33333333-3333-4333-8333-333333333333';
const deviceUuid = '44444444-4444-4444-8444-444444444444';
const deviceCredUuid = '55555555-5555-4555-8555-555555555555';
const sectorUuid = '66666666-6666-4666-8666-666666666666';

function makeHttpMockPrisma() {
  const sgmSecret = generateOpaqueSecret(32);
  const deviceSecret = generateOpaqueSecret(32);
  const sgmCred = {
    id: credentialUuid,
    serviceClientId: clientUuid,
    secretHash: hashSecret(sgmSecret),
    createdAt: new Date(),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    serviceClient: {
      id: clientUuid,
      clientId: 'sgm-http',
      name: 'SGM HTTP',
      status: ServiceClientStatus.ACTIVE,
      scopes: [SGM_SCOPES.STORES_READ, SGM_SCOPES.COMMANDS_CREATE, SGM_SCOPES.EVENTS_READ]
    }
  };
  const devCred = {
    id: deviceCredUuid,
    deviceId: deviceUuid,
    secretHash: hashSecret(deviceSecret),
    createdAt: new Date(),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    device: {
      id: deviceUuid,
      deviceUid: 'esp-http-1',
      name: 'ESP HTTP',
      function: 'LIGHTING',
      status: 'ACTIVE',
      firmwareVersion: '1.0.0',
      sectorId: sectorUuid,
      lastSeenAt: null
    }
  };
  const storeRow = { id: storeUuid, name: 'Loja HTTP', externalId: 'sgm-store-1' };
  const grantRow = {
    serviceClientId: clientUuid,
    storeId: storeUuid,
    scopes: [SGM_SCOPES.STORES_READ, SGM_SCOPES.COMMANDS_CREATE, SGM_SCOPES.EVENTS_READ],
    store: storeRow
  };

  const prisma = {
    sgmSecret,
    deviceSecret,
    store: {
      async findUnique({ where }) {
        return where.id === storeUuid ? storeRow : null;
      }
    },
    sector: { async findUnique() { return null; } },
    device: {
      async findUnique({ where }) {
        return where.id === deviceUuid ? { ...devCred.device, sector: { storeId: storeUuid } } : null;
      }
    },
    deviceEvent: { async findUnique() { return null; }, async findMany() { return []; } },
    deviceCommand: { async findUnique() { return null; } },
    serviceClient: {},
    serviceCredential: {
      async findUnique({ where }) {
        return where.secretHash === sgmCred.secretHash ? sgmCred : null;
      },
      async updateMany() {
        return { count: 1 };
      }
    },
    serviceStoreGrant: {
      async findMany() {
        return [grantRow];
      }
    },
    deviceCredential: {
      async findUnique({ where }) {
        return where.secretHash === devCred.secretHash ? devCred : null;
      },
      async updateMany() {
        return { count: 1 };
      }
    },
    deviceEnrollment: { async findUnique() { return null; } },
    securityAuditEvent: { async create({ data }) { return data; } },
    async $queryRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('WITH candidates AS')) return [];
      if (sql.includes('SELECT clock_timestamp()')) return [{ now: new Date() }];
      if (sql.includes('FROM "service_clients"')) return values[0] === clientUuid ? [sgmCred.serviceClient] : [];
      if (sql.includes('FROM "service_credentials"')) return values[0] === credentialUuid ? [sgmCred] : [];
      if (sql.includes('FROM "service_store_grants"')) {
        return values[0] === clientUuid && values[1] === storeUuid ? [grantRow] : [];
      }
      if (sql.includes('FROM "devices"')) {
        return values[0] === deviceUuid ? [{ ...devCred.device, storeId: storeUuid }] : [];
      }
      return [];
    },
    async $executeRaw() {
      return 0;
    },
    async $transaction(callback) {
      return callback(prisma);
    }
  };

  return prisma;
}

async function withTestServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('HTTP security: enforces auth, propagates request IDs, and translates ZodError/ServiceError safely', async () => {
  const prisma = makeHttpMockPrisma();
  const app = createApp({ prisma, rateLimitStore: createMemoryRateLimitStore() });

  await withTestServer(app, async (baseUrl) => {
    const unauthSgm = await fetch(`${baseUrl}/v1/sgm/stores`, {
      headers: { 'x-request-id': 'req-test-001' }
    });
    assert.equal(unauthSgm.status, 401);
    assert.equal(unauthSgm.headers.get('x-request-id'), 'req-test-001');
    assert.equal(unauthSgm.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(unauthSgm.headers.get('x-frame-options'), 'DENY');
    assert.equal(unauthSgm.headers.get('x-powered-by'), null);
    assert.deepEqual(await unauthSgm.json(), {
      error: {
        code: 'SERVICE_AUTH_REQUIRED',
        message: 'Autenticação de cliente de serviço obrigatória.'
      }
    });

    const unauthDevice = await fetch(`${baseUrl}/v1/device/me/commands/poll`, { method: 'POST' });
    assert.equal(unauthDevice.status, 401);
    assert.equal((await unauthDevice.json()).error.code, 'DEVICE_AUTH_REQUIRED');

    // SGM Basic auth e validação de query string inválida
    const basicToken = Buffer.from(`sgm-http:${prisma.sgmSecret}`).toString('base64');
    const badQuery = await fetch(`${baseUrl}/v1/sgm/devices/${deviceUuid}/events?limit=abc`, {
      headers: { authorization: `Basic ${basicToken}` }
    });
    assert.equal(badQuery.status, 400);
    assert.equal((await badQuery.json()).error.code, 'VALIDATION_ERROR');

    // SGM headers X-Client-Id / X-Client-Secret e body deviceId conflitante
    const mismatchCmd = await fetch(`${baseUrl}/v1/sgm/devices/${deviceUuid}/commands`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-id': 'sgm-http',
        'x-client-secret': prisma.sgmSecret
      },
      body: JSON.stringify({
        deviceId: storeUuid,
        commandType: 'LIGHTING_SET',
        payload: { state: 'ON' },
        idempotencyKey: 'k-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      })
    });
    assert.equal(mismatchCmd.status, 400);
    assert.equal((await mismatchCmd.json()).error.code, 'DEVICE_ID_MISMATCH');

    // Criação de setor sem scope sectors:create é negada com 403
    const deniedSectorCreate = await fetch(`${baseUrl}/v1/sgm/stores/${storeUuid}/sectors`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-id': 'sgm-http',
        'x-client-secret': prisma.sgmSecret
      },
      body: JSON.stringify({ name: 'Setor sem permissão' })
    });
    assert.equal(deniedSectorCreate.status, 403);
    assert.equal((await deniedSectorCreate.json()).error.code, 'SERVICE_SCOPE_DENIED');

    // Enrollment com ZodError não vaza segredo no body
    const secretSentinel = 'short-secret-sentinel';
    const badEnroll = await fetch(`${baseUrl}/v1/device/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enrollmentToken: secretSentinel, deviceSecret: secretSentinel })
    });
    assert.equal(badEnroll.status, 400);
    const badEnrollBody = await badEnroll.json();
    assert.equal(badEnrollBody.error.code, 'VALIDATION_ERROR');
    assert.equal(JSON.stringify(badEnrollBody).includes(secretSentinel), false);
  });
});

test('HTTP rate limiting: applies configured policies keyed by IP and credential public ID', async () => {
  const prisma = makeHttpMockPrisma();
  const seenKeys = [];
  const counts = new Map();
  const trackingStore = {
    async consume(key, { max }) {
      seenKeys.push(key);
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return {
        allowed: next <= max,
        remaining: Math.max(0, max - next),
        resetAt: Date.now() + 60_000
      };
    }
  };

  const app = createApp({
    prisma,
    rateLimitStore: trackingStore,
    rateLimits: {
      enrollment: { windowMs: 60_000, max: 1 },
      device: { windowMs: 60_000, max: 1 },
      sgm: { windowMs: 60_000, max: 1 }
    }
  });

  await withTestServer(app, async (baseUrl) => {
    // Device polling: chave usa credentialUuid, nunca deviceSecret
    const poll1 = await fetch(`${baseUrl}/v1/device/me/commands/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${prisma.deviceSecret}` }
    });
    assert.equal(poll1.status, 200);

    const poll2 = await fetch(`${baseUrl}/v1/device/me/commands/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${prisma.deviceSecret}` }
    });
    assert.equal(poll2.status, 429);
    assert.ok(poll2.headers.get('retry-after'));

    // SGM stores: chave usa credentialUuid, nunca sgmSecret
    const sgm1 = await fetch(`${baseUrl}/v1/sgm/stores`, {
      headers: { 'x-client-id': 'sgm-http', 'x-client-secret': prisma.sgmSecret }
    });
    assert.equal(sgm1.status, 200);

    const sgm2 = await fetch(`${baseUrl}/v1/sgm/stores`, {
      headers: { 'x-client-id': 'sgm-http', 'x-client-secret': prisma.sgmSecret }
    });
    assert.equal(sgm2.status, 429);

    const joinedKeys = seenKeys.join('|');
    assert.equal(joinedKeys.includes(`device:${deviceCredUuid}`), true);
    assert.equal(joinedKeys.includes(`sgm:${credentialUuid}`), true);
    assert.equal(joinedKeys.includes(prisma.deviceSecret), false);
    assert.equal(joinedKeys.includes(prisma.sgmSecret), false);
  });
});
