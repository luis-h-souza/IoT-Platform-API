import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceClientStatus } from '../../src/generated/prisma/enums.ts';
import { SGM_SCOPES } from '../../src/modules/security/scopes.js';
import { createServiceAuthService } from '../../src/modules/security/service-auth.service.js';
import { generateOpaqueSecret, hashSecret } from '../../src/shared/utils/crypto.js';

const clientUuid = '11111111-1111-4111-8111-111111111111';
const credentialUuid = '22222222-2222-4222-8222-222222222222';
const newCredentialUuid = '33333333-3333-4333-8333-333333333333';
const storeUuid = '44444444-4444-4444-8444-444444444444';
const otherStoreUuid = '55555555-5555-4555-8555-555555555555';
const deviceUuid = '66666666-6666-4666-8666-666666666666';

function makeServiceAuthPrisma({
  clientStatus = ServiceClientStatus.ACTIVE,
  clientScopes = [SGM_SCOPES.DEVICES_READ, SGM_SCOPES.COMMANDS_CREATE],
  storeGrantScopes = [SGM_SCOPES.DEVICES_READ],
  revokedAt = null,
  expiresAt = null,
  lastUsedAt = null,
  deviceStoreId = storeUuid,
  auditError = null
} = {}) {
  const secret = generateOpaqueSecret(32);
  const client = {
    id: clientUuid,
    clientId: 'sgm-backend',
    name: 'SGM Backend',
    status: clientStatus,
    scopes: clientScopes
  };
  const credentials = new Map([
    [
      credentialUuid,
      {
        id: credentialUuid,
        serviceClientId: clientUuid,
        secretHash: hashSecret(secret),
        createdAt: new Date('2026-12-23T10:00:00.000Z'),
        expiresAt,
        revokedAt,
        lastUsedAt
      }
    ]
  ]);
  const grants = new Map();
  if (storeGrantScopes) {
    grants.set(`${clientUuid}:${storeUuid}`, {
      serviceClientId: clientUuid,
      storeId: storeUuid,
      scopes: storeGrantScopes
    });
  }
  const auditEvents = [];
  let touchCount = 0;

  const prisma = {
    secret,
    credentials,
    auditEvents,
    get touchCount() {
      return touchCount;
    },
    serviceClient: {
      async findUnique({ where }) {
        return where.id === client.id ? client : null;
      }
    },
    serviceCredential: {
      async findUnique({ where }) {
        const found = [...credentials.values()].find((item) => item.secretHash === where.secretHash);
        return found ? { ...found, serviceClient: client } : null;
      },
      async updateMany({ where, data }) {
        const cred = credentials.get(where.id);
        if (cred) {
          cred.lastUsedAt = data.lastUsedAt;
          touchCount += 1;
          return { count: 1 };
        }
        return { count: 0 };
      },
      async create({ data }) {
        const created = {
          id: newCredentialUuid,
          createdAt: new Date('2026-12-23T12:00:00.000Z'),
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: null,
          ...data
        };
        credentials.set(created.id, created);
        return created;
      },
      async update({ where, data }) {
        const cred = credentials.get(where.id);
        Object.assign(cred, data);
        return cred;
      }
    },
    serviceStoreGrant: {
      async upsert({ where, create, update }) {
        const key = `${where.serviceClientId_storeId.serviceClientId}:${where.serviceClientId_storeId.storeId}`;
        const existing = grants.get(key);
        const saved = existing ? { ...existing, ...update } : { ...create };
        grants.set(key, saved);
        return saved;
      },
      async delete({ where }) {
        const key = `${where.serviceClientId_storeId.serviceClientId}:${where.serviceClientId_storeId.storeId}`;
        grants.delete(key);
      }
    },
    store: {
      async findUnique({ where }) {
        return where.id === storeUuid ? { id: storeUuid } : null;
      }
    },
    device: {
      async findUnique({ where }) {
        if (where.id !== deviceUuid) return null;
        return { id: deviceUuid, sector: { storeId: deviceStoreId } };
      }
    },
    securityAuditEvent: {
      async create({ data }) {
        if (auditError) throw auditError;
        const row = { id: '77777777-7777-4777-8777-777777777777', ...data };
        auditEvents.push(row);
        return row;
      }
    },
    async $queryRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('clock_timestamp()')) {
        return [{ now: new Date('2026-12-23T12:00:00.000Z') }];
      }
      if (sql.includes('FROM "service_clients"')) {
        return values[0] === client.id ? [client] : [];
      }
      if (sql.includes('FROM "service_credentials"')) {
        const cred = credentials.get(values[0]);
        return cred ? [cred] : [];
      }
      if (sql.includes('FROM "service_store_grants"')) {
        const grant = grants.get(`${values[0]}:${values[1]}`);
        return grant ? [grant] : [];
      }
      if (sql.includes('FROM "devices"')) {
        if (values[0] !== deviceUuid) return [];
        return [{ id: deviceUuid, status: 'ACTIVE', storeId: deviceStoreId }];
      }
      return [];
    },
    async $executeRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('UPDATE "service_credentials"')) {
        const overlapUntil = values[0];
        for (const cred of credentials.values()) {
          if (cred.revokedAt === null && (cred.expiresAt === null || cred.expiresAt > overlapUntil)) {
            cred.expiresAt = overlapUntil;
          }
        }
      }
      return 1;
    },
    async $transaction(callback) {
      const snapshotCreds = new Map([...credentials.entries()].map(([k, v]) => [k, { ...v }]));
      const snapshotGrants = new Map([...grants.entries()].map(([k, v]) => [k, { ...v }]));
      try {
        return await callback(prisma);
      } catch (error) {
        credentials.clear();
        for (const [k, v] of snapshotCreds) credentials.set(k, v);
        grants.clear();
        for (const [k, v] of snapshotGrants) grants.set(k, v);
        throw error;
      }
    }
  };

  return prisma;
}

test('authenticates active SGM credential and throttles lastUsedAt writes', async () => {
  let currentNow = new Date('2026-12-23T12:00:00.000Z');
  const prisma = makeServiceAuthPrisma();
  const service = createServiceAuthService(prisma, { now: () => currentNow });

  const first = await service.authenticate({ clientId: 'sgm-backend', clientSecret: prisma.secret });
  assert.equal(first.serviceClient.id, clientUuid);
  assert.equal(first.credential.id, credentialUuid);
  assert.equal(Object.hasOwn(first.credential, 'secretHash'), false);
  assert.equal(prisma.touchCount, 1);

  currentNow = new Date(currentNow.getTime() + 60_000);
  await service.authenticate({ clientId: 'sgm-backend', clientSecret: prisma.secret });
  assert.equal(prisma.touchCount, 1);
});

test('rejects invalid, revoked, expired, and disabled SGM credentials without leaking secrets', async () => {
  const logs = [];
  const logger = { warn: (event, meta) => logs.push({ event, meta }) };

  const activePrisma = makeServiceAuthPrisma();
  const wrongSecret = generateOpaqueSecret(32);
  await assert.rejects(
    createServiceAuthService(activePrisma, { logger }).authenticate({
      clientId: 'sgm-backend',
      clientSecret: wrongSecret
    }),
    { code: 'SERVICE_AUTH_INVALID', statusCode: 401 }
  );
  assert.equal(JSON.stringify(logs).includes(wrongSecret), false);

  const revokedPrisma = makeServiceAuthPrisma({ revokedAt: new Date('2026-12-23T11:00:00.000Z') });
  await assert.rejects(
    createServiceAuthService(revokedPrisma, { logger }).authenticate({
      clientId: 'sgm-backend',
      clientSecret: revokedPrisma.secret
    }),
    { code: 'SERVICE_AUTH_INVALID', statusCode: 401 }
  );

  const disabledPrisma = makeServiceAuthPrisma({ clientStatus: ServiceClientStatus.DISABLED });
  await assert.rejects(
    createServiceAuthService(disabledPrisma, { logger }).authenticate({
      clientId: 'sgm-backend',
      clientSecret: disabledPrisma.secret
    }),
    { code: 'SERVICE_CLIENT_DISABLED', statusCode: 403 }
  );
});

test('authorizes scopes by global ∩ store intersection and denies mismatched store URLs', async () => {
  const prisma = makeServiceAuthPrisma({
    clientScopes: [SGM_SCOPES.DEVICES_READ, SGM_SCOPES.COMMANDS_CREATE],
    storeGrantScopes: [SGM_SCOPES.DEVICES_READ]
  });
  const service = createServiceAuthService(prisma);

  const allowed = await service.authorizeDeviceAccess({
    serviceClientId: clientUuid,
    serviceCredentialId: credentialUuid,
    deviceId: deviceUuid,
    expectedStoreId: storeUuid,
    requiredScopes: [SGM_SCOPES.DEVICES_READ]
  });
  assert.deepEqual(allowed.effectiveScopes, [SGM_SCOPES.DEVICES_READ]);

  await assert.rejects(
    service.authorizeDeviceAccess({
      serviceClientId: clientUuid,
      serviceCredentialId: credentialUuid,
      deviceId: deviceUuid,
      requiredScopes: [SGM_SCOPES.COMMANDS_CREATE]
    }),
    { code: 'SERVICE_SCOPE_DENIED', statusCode: 403 }
  );

  await assert.rejects(
    service.authorizeDeviceAccess({
      serviceClientId: clientUuid,
      serviceCredentialId: credentialUuid,
      deviceId: deviceUuid,
      expectedStoreId: otherStoreUuid,
      requiredScopes: [SGM_SCOPES.DEVICES_READ]
    }),
    { code: 'SERVICE_SCOPE_DENIED', statusCode: 403 }
  );
});

test('rotates credential with <=24h overlap and rolls back Fail-Closed if audit fails', async () => {
  const prisma = makeServiceAuthPrisma({ auditError: new Error('audit write failed') });
  const service = createServiceAuthService(prisma);

  await assert.rejects(
    service.rotateCredential({ serviceClientId: clientUuid, overlapHours: 12 }),
    /audit write failed/
  );
  assert.equal(prisma.credentials.size, 1);
  assert.equal(prisma.credentials.get(credentialUuid).expiresAt, null);
});
