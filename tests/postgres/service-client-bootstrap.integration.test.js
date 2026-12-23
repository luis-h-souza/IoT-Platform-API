import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { SGM_SCOPES } from '../../src/modules/security/scopes.js';
import { createServiceAuthService } from '../../src/modules/security/service-auth.service.js';
import { createServiceClientBootstrapService } from '../../src/modules/security/service-client-bootstrap.service.js';
import { createIntegrationContext, disconnectIntegrationDatabase, prisma, uniqueValue } from './support.js';

const context = createIntegrationContext();
const bootstrapService = createServiceClientBootstrapService(prisma);
const serviceAuthService = createServiceAuthService(prisma);

after(async () => {
  try {
    await context.cleanup();
  } finally {
    await disconnectIntegrationDatabase();
  }
});

test('PostgreSQL: bootstrap provisiona ServiceClient, Store por externalId, grant e credencial autenticável', async () => {
  const clientId = uniqueValue('sgm-bootstrap', context.runId);
  const externalStoreId = uniqueValue('sgm-loja-uuid', context.runId);

  const firstRun = await bootstrapService.bootstrap({
    clientId,
    name: 'SGM Bootstrap Integration',
    scopes: [SGM_SCOPES.STORES_READ, SGM_SCOPES.DEVICES_READ],
    externalStores: [{ externalId: externalStoreId, name: 'Loja Bootstrap' }],
    storeScopes: [SGM_SCOPES.STORES_READ],
    actorId: 'pg-bootstrap-test'
  });

  context.track(context.ids.serviceClientIds, firstRun.serviceClient.id);
  context.track(context.ids.serviceCredentialIds, firstRun.credential.credentialId);
  context.track(context.ids.storeIds, firstRun.stores[0].id);
  context.track(context.ids.serviceStoreGrants, {
    serviceClientId: firstRun.serviceClient.id,
    storeId: firstRun.stores[0].id
  });

  assert.equal(firstRun.created, true);
  assert.ok(firstRun.credential?.clientSecret);

  const authed = await serviceAuthService.authenticate({
    clientId,
    clientSecret: firstRun.credential.clientSecret
  });
  assert.equal(authed.serviceClient.id, firstRun.serviceClient.id);

  const stores = await serviceAuthService.listAuthorizedStores({
    serviceClientId: authed.serviceClient.id,
    serviceCredentialId: authed.credential.id,
    requiredScopes: [SGM_SCOPES.STORES_READ]
  });
  assert.equal(stores.some((store) => store.id === firstRun.stores[0].id), true);

  // Reexecução idempotente com outra loja atualiza grants sem emitir credencial extra
  const secondStore = await prisma.store.create({
    data: { name: 'Loja Extra', externalId: uniqueValue('sgm-loja-2', randomUUID()) }
  });
  context.track(context.ids.storeIds, secondStore.id);

  const secondRun = await bootstrapService.bootstrap({
    clientId,
    name: 'SGM Bootstrap Integration Updated',
    scopes: [SGM_SCOPES.STORES_READ, SGM_SCOPES.DEVICES_READ],
    storeIds: [secondStore.id],
    storeScopes: [SGM_SCOPES.STORES_READ]
  });
  context.track(context.ids.serviceStoreGrants, {
    serviceClientId: firstRun.serviceClient.id,
    storeId: secondStore.id
  });

  assert.equal(secondRun.created, false);
  assert.equal(secondRun.credential, null);

  const storesAfter = await serviceAuthService.listAuthorizedStores({
    serviceClientId: authed.serviceClient.id,
    serviceCredentialId: authed.credential.id,
    requiredScopes: [SGM_SCOPES.STORES_READ]
  });
  assert.equal(storesAfter.length, 2);
});
