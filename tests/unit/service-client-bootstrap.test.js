import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseBootstrapCliArgs } from '../../scripts/bootstrap-sgm-client.js';
import { ServiceClientStatus } from '../../src/generated/prisma/enums.ts';
import { SGM_SCOPES } from '../../src/modules/security/scopes.js';
import { createServiceClientBootstrapService } from '../../src/modules/security/service-client-bootstrap.service.js';
import { verifySecretHash } from '../../src/shared/utils/crypto.js';

function makeBootstrapPrisma({ existingClient = null, stores = [] } = {}) {
  const clientRows = new Map(existingClient ? [[existingClient.id, { ...existingClient }]] : []);
  const credentialRows = new Map();
  const storeRows = new Map(stores.map((store) => [store.id, { ...store }]));
  const grantRows = new Map();
  const auditEvents = [];

  const prisma = {
    clientRows,
    credentialRows,
    storeRows,
    grantRows,
    auditEvents,
    serviceClient: {
      async findUnique({ where }) {
        return [...clientRows.values()].find((item) => item.clientId === where.clientId) ?? null;
      },
      async create({ data }) {
        const row = { id: randomUUID(), ...data };
        clientRows.set(row.id, row);
        return { ...row };
      },
      async update({ where, data }) {
        const row = clientRows.get(where.id);
        Object.assign(row, data);
        return { ...row };
      }
    },
    serviceCredential: {
      async create({ data }) {
        const row = { id: randomUUID(), createdAt: new Date(), ...data };
        credentialRows.set(row.id, row);
        return { ...row };
      }
    },
    store: {
      async findUnique({ where }) {
        if (where.id) return storeRows.get(where.id) ?? null;
        return [...storeRows.values()].find((item) => item.externalId === where.externalId) ?? null;
      },
      async create({ data }) {
        const row = { id: randomUUID(), ...data };
        storeRows.set(row.id, row);
        return { ...row };
      }
    },
    serviceStoreGrant: {
      async upsert({ where, create, update }) {
        const key = `${where.serviceClientId_storeId.serviceClientId}:${where.serviceClientId_storeId.storeId}`;
        const existing = grantRows.get(key);
        const row = existing ? { ...existing, ...update } : { ...create };
        grantRows.set(key, row);
        return { ...row };
      }
    },
    securityAuditEvent: {
      async create({ data }) {
        const row = { id: randomUUID(), ...data };
        auditEvents.push(row);
        return row;
      }
    },
    async $queryRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('FROM "service_clients"')) {
        const row = clientRows.get(values[0]);
        return row ? [{ ...row }] : [];
      }
      if (sql.includes('FROM "service_store_grants"')) {
        const row = grantRows.get(`${values[0]}:${values[1]}`);
        return row ? [{ ...row }] : [];
      }
      return [];
    },
    async $transaction(callback) {
      return callback(prisma);
    }
  };

  return prisma;
}

test('CLI arg parser parses client, scopes, external stores, and credential flags', () => {
  const storeId = randomUUID();
  const parsed = parseBootstrapCliArgs([
    '--client-id',
    'sgm-dev',
    '--name',
    'SGM Dev',
    '--scopes',
    'stores:read, devices:read',
    '--store-scopes',
    'stores:read',
    '--store-id',
    storeId,
    '--store-external',
    '11111111-1111-4111-8111-111111111111:Loja Centro',
    '--no-issue-credential',
    '--json'
  ]);

  assert.equal(parsed.help, false);
  assert.equal(parsed.json, true);
  assert.deepEqual(parsed.input, {
    clientId: 'sgm-dev',
    name: 'SGM Dev',
    scopes: ['stores:read', 'devices:read'],
    storeScopes: ['stores:read'],
    storeIds: [storeId],
    externalStores: [
      { externalId: '11111111-1111-4111-8111-111111111111', name: 'Loja Centro' }
    ],
    issueCredential: false
  });

  assert.throws(
    () =>
      parseBootstrapCliArgs([
        '--client-id',
        'sgm-dev',
        '--name',
        'SGM Dev',
        '--issue-credential',
        '--no-issue-credential'
      ]),
    /issue-credential/
  );
});

test('bootstrap creates client, hashes one-time secret, creates external store, grants scopes, and audits', async () => {
  const existingStoreId = randomUUID();
  const prisma = makeBootstrapPrisma({
    stores: [{ id: existingStoreId, name: 'Loja Existente', externalId: 'ext-1' }]
  });
  const service = createServiceClientBootstrapService(prisma);

  const result = await service.bootstrap({
    clientId: 'sgm-prod',
    name: 'SGM Backend',
    scopes: [SGM_SCOPES.STORES_READ, SGM_SCOPES.COMMANDS_CREATE],
    storeIds: [existingStoreId],
    externalStores: [{ externalId: 'sgm-loja-uuid-2', name: 'Loja Nova' }],
    storeScopes: [SGM_SCOPES.STORES_READ],
    actorId: 'ops-user'
  });

  assert.equal(result.created, true);
  assert.ok(result.credential);
  assert.equal(result.stores.length, 2);

  const storedCred = prisma.credentialRows.get(result.credential.credentialId);
  assert.equal(verifySecretHash(result.credential.clientSecret, storedCred.secretHash), true);
  assert.notEqual(storedCred.secretHash, result.credential.clientSecret);

  assert.equal(prisma.auditEvents.length, 1);
  assert.equal(prisma.auditEvents[0].action, 'SERVICE_CLIENT_BOOTSTRAPPED');
  assert.equal(
    JSON.stringify(prisma.auditEvents[0]).includes(result.credential.clientSecret),
    false
  );
});

test('bootstrap updates existing active client idempotently without minting extra credential by default', async () => {
  const existingClient = {
    id: randomUUID(),
    clientId: 'sgm-existing',
    name: 'Old Name',
    status: ServiceClientStatus.ACTIVE,
    scopes: [SGM_SCOPES.STORES_READ]
  };
  const prisma = makeBootstrapPrisma({ existingClient });
  const service = createServiceClientBootstrapService(prisma);

  const rerun = await service.bootstrap({
    clientId: 'sgm-existing',
    name: 'New Name',
    scopes: [SGM_SCOPES.STORES_READ, SGM_SCOPES.DEVICES_READ]
  });

  assert.equal(rerun.created, false);
  assert.equal(rerun.credential, null);
  assert.equal(prisma.credentialRows.size, 0);
  assert.equal(rerun.serviceClient.name, 'New Name');
});
