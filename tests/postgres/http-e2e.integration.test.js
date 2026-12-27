import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, test } from 'node:test';
import { createApp } from '../../src/app.js';
import { createMemoryRateLimitStore } from '../../src/middlewares/rate-limit.js';
import {
  CommandStatus,
  DeviceStatus,
  SecurityActorType,
  ServiceClientStatus
} from '../../src/generated/prisma/enums.ts';
import { createSectorService } from '../../src/modules/sectors/sector.service.js';
import { SGM_SCOPES } from '../../src/modules/security/scopes.js';
import { createServiceAuthService } from '../../src/modules/security/service-auth.service.js';
import { createStoreService } from '../../src/modules/stores/store.service.js';
import { generateOpaqueSecret, hashSecret } from '../../src/shared/utils/crypto.js';
import {
  createIntegrationContext,
  disconnectIntegrationDatabase,
  prisma,
  uniqueValue
} from './support.js';

const context = createIntegrationContext();
const storeService = createStoreService(prisma);
const sectorService = createSectorService(prisma);
const serviceAuthService = createServiceAuthService(prisma);

async function withAppServer(run) {
  const app = createApp({ prisma, rateLimitStore: createMemoryRateLimitStore() });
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

after(async () => {
  try {
    await context.cleanup();
  } finally {
    await disconnectIntegrationDatabase();
  }
});

test('HTTP + PostgreSQL E2E: fluxo completo SGM <-> ESP32 com isolamento por loja e ciclo de vida', async () => {
  const storeA = await storeService.create({
    name: 'Loja E2E A',
    externalId: uniqueValue('e2e-store-a', randomUUID())
  });
  context.track(context.ids.storeIds, storeA.id);

  const storeB = await storeService.create({
    name: 'Loja E2E B',
    externalId: uniqueValue('e2e-store-b', randomUUID())
  });
  context.track(context.ids.storeIds, storeB.id);

  const sectorA = await sectorService.create({ storeId: storeA.id, name: 'Salão A' });
  context.track(context.ids.sectorIds, sectorA.id);
  const sectorB = await sectorService.create({ storeId: storeB.id, name: 'Salão B' });
  context.track(context.ids.sectorIds, sectorB.id);

  const sgmSecret = generateOpaqueSecret(32);
  const sgmClient = await prisma.serviceClient.create({
    data: {
      clientId: uniqueValue('sgm-e2e', randomUUID()),
      name: 'SGM E2E Client',
      status: ServiceClientStatus.ACTIVE,
      scopes: [
        SGM_SCOPES.STORES_READ,
        SGM_SCOPES.SECTORS_READ,
        SGM_SCOPES.SECTORS_CREATE,
        SGM_SCOPES.DEVICES_READ,
        SGM_SCOPES.DEVICES_CREATE,
        SGM_SCOPES.DEVICES_PROVISION,
        SGM_SCOPES.DEVICES_ACTIVATE,
        SGM_SCOPES.DEVICES_DISABLE,
        SGM_SCOPES.COMMANDS_CREATE,
        SGM_SCOPES.COMMANDS_READ,
        SGM_SCOPES.EVENTS_READ,
        SGM_SCOPES.CREDENTIALS_REVOKE
      ]
    }
  });
  context.track(context.ids.serviceClientIds, sgmClient.id);

  const sgmCredential = await prisma.serviceCredential.create({
    data: {
      serviceClientId: sgmClient.id,
      secretHash: hashSecret(sgmSecret)
    }
  });
  context.track(context.ids.serviceCredentialIds, sgmCredential.id);

  await serviceAuthService.upsertStoreGrant({
    serviceClientId: sgmClient.id,
    storeId: storeA.id,
    scopes: [
      SGM_SCOPES.STORES_READ,
      SGM_SCOPES.SECTORS_READ,
      SGM_SCOPES.SECTORS_CREATE,
      SGM_SCOPES.DEVICES_READ,
      SGM_SCOPES.DEVICES_CREATE,
      SGM_SCOPES.DEVICES_PROVISION,
      SGM_SCOPES.DEVICES_ACTIVATE,
      SGM_SCOPES.DEVICES_DISABLE,
      SGM_SCOPES.COMMANDS_CREATE,
      SGM_SCOPES.COMMANDS_READ,
      SGM_SCOPES.EVENTS_READ,
      SGM_SCOPES.CREDENTIALS_REVOKE
    ],
    actorType: SecurityActorType.SYSTEM,
    actorId: 'e2e-test'
  });
  context.track(context.ids.serviceStoreGrants, {
    serviceClientId: sgmClient.id,
    storeId: storeA.id
  });

  const sgmHeaders = {
    'content-type': 'application/json',
    'x-client-id': sgmClient.clientId,
    'x-client-secret': sgmSecret,
    'x-audit-user-id': 'sgm-user-42'
  };

  await withAppServer(async (baseUrl) => {
    // 1. SGM lista apenas lojas com grant
    const storesRes = await fetch(`${baseUrl}/v1/sgm/stores`, { headers: sgmHeaders });
    assert.equal(storesRes.status, 200);
    const { stores } = await storesRes.json();
    assert.ok(stores.some((item) => item.id === storeA.id));
    assert.equal(stores.some((item) => item.id === storeB.id), false);

    // 2. SGM não acessa Loja B nem cria dispositivo em setor da Loja B usando URL da Loja A
    const forbiddenStoreB = await fetch(`${baseUrl}/v1/sgm/stores/${storeB.id}`, {
      headers: sgmHeaders
    });
    assert.equal(forbiddenStoreB.status, 403);

    const crossStoreCreate = await fetch(`${baseUrl}/v1/sgm/stores/${storeA.id}/devices`, {
      method: 'POST',
      headers: sgmHeaders,
      body: JSON.stringify({
        deviceUid: uniqueValue('esp-cross', randomUUID()),
        name: 'Cross Store',
        function: 'LIGHTING',
        sectorId: sectorB.id
      })
    });
    assert.equal(crossStoreCreate.status, 404);

    // 3. SGM cria setor/subsetor via HTTP na Loja A, valida storeId mismatch e cross-store parentId
    const mismatchSectorRes = await fetch(`${baseUrl}/v1/sgm/stores/${storeA.id}/sectors`, {
      method: 'POST',
      headers: sgmHeaders,
      body: JSON.stringify({ storeId: storeB.id, name: 'Mismatch' })
    });
    assert.equal(mismatchSectorRes.status, 400);
    assert.equal((await mismatchSectorRes.json()).error.code, 'STORE_ID_MISMATCH');

    const crossParentRes = await fetch(`${baseUrl}/v1/sgm/stores/${storeA.id}/sectors`, {
      method: 'POST',
      headers: sgmHeaders,
      body: JSON.stringify({ name: 'Cross Parent', parentId: sectorB.id })
    });
    assert.equal(crossParentRes.status, 409);
    assert.equal((await crossParentRes.json()).error.code, 'PARENT_SECTOR_STORE_MISMATCH');

    const createSubsectorRes = await fetch(`${baseUrl}/v1/sgm/stores/${storeA.id}/sectors`, {
      method: 'POST',
      headers: sgmHeaders,
      body: JSON.stringify({
        name: 'Iluminação Salão A',
        parentId: sectorA.id,
        description: 'Circuito principal'
      })
    });
    assert.equal(createSubsectorRes.status, 201);
    const { sector: subsectorA } = await createSubsectorRes.json();
    context.track(context.ids.sectorIds, subsectorA.id);
    assert.equal(subsectorA.parentId, sectorA.id);
    assert.equal(subsectorA.storeId, storeA.id);

    const listSectorsRes = await fetch(`${baseUrl}/v1/sgm/stores/${storeA.id}/sectors`, {
      headers: sgmHeaders
    });
    assert.equal(listSectorsRes.status, 200);
    assert.ok((await listSectorsRes.json()).sectors.some((item) => item.id === subsectorA.id));

    // SGM cria dispositivo na Loja A (no subsetor criado via HTTP) e emite enrollment
    const createDeviceRes = await fetch(`${baseUrl}/v1/sgm/stores/${storeA.id}/devices`, {
      method: 'POST',
      headers: sgmHeaders,
      body: JSON.stringify({
        deviceUid: uniqueValue('esp-e2e', randomUUID()),
        name: 'Iluminação Salão A',
        function: 'LIGHTING',
        sectorId: subsectorA.id
      })
    });
    assert.equal(createDeviceRes.status, 201);
    const { device } = await createDeviceRes.json();
    context.track(context.ids.deviceIds, device.id);
    assert.equal(device.status, DeviceStatus.PROVISIONING);

    const issueRes = await fetch(`${baseUrl}/v1/sgm/devices/${device.id}/enrollments`, {
      method: 'POST',
      headers: sgmHeaders
    });
    assert.equal(issueRes.status, 201);
    const { enrollment } = await issueRes.json();
    context.track(context.ids.deviceEnrollmentIds, enrollment.enrollmentId);

    // 4. ESP32 consome enrollment (e repete de forma idempotente)
    const deviceSecret = generateOpaqueSecret(32);
    const enrollRes1 = await fetch(`${baseUrl}/v1/device/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: enrollment.enrollmentToken,
        deviceSecret
      })
    });
    assert.equal(enrollRes1.status, 201);
    const enrollBody1 = await enrollRes1.json();
    context.track(context.ids.deviceCredentialIds, enrollBody1.credentialId);
    assert.equal(enrollBody1.idempotent, false);

    const enrollRes2 = await fetch(`${baseUrl}/v1/device/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: enrollment.enrollmentToken,
        deviceSecret
      })
    });
    assert.equal(enrollRes2.status, 200);
    assert.equal((await enrollRes2.json()).idempotent, true);

    // 5. Em PROVISIONING, ESP32 é bloqueado nas rotas operacionais
    const deviceHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${deviceSecret}`
    };
    const provPoll = await fetch(`${baseUrl}/v1/device/me/commands/poll`, {
      method: 'POST',
      headers: deviceHeaders
    });
    assert.equal(provPoll.status, 403);

    // 6. SGM ativa dispositivo e cria comando
    const activateRes = await fetch(`${baseUrl}/v1/sgm/devices/${device.id}/activate`, {
      method: 'POST',
      headers: sgmHeaders
    });
    assert.equal(activateRes.status, 200);
    assert.equal((await activateRes.json()).device.status, DeviceStatus.ACTIVE);

    const createCmdRes = await fetch(`${baseUrl}/v1/sgm/devices/${device.id}/commands`, {
      method: 'POST',
      headers: sgmHeaders,
      body: JSON.stringify({
        commandType: 'LIGHTING_SET',
        payload: { state: 'ON' },
        idempotencyKey: uniqueValue('e2e-cmd', randomUUID()),
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString()
      })
    });
    assert.equal(createCmdRes.status, 201);
    const { command: createdCmd } = await createCmdRes.json();
    context.track(context.ids.commandIds, createdCmd.id);
    assert.equal(createdCmd.requestedBy, 'sgm-user-42');

    // 7. ESP32 faz poll, envia ACK via evento e conclui resultado
    const pollRes = await fetch(`${baseUrl}/v1/device/me/commands/poll`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ limit: 5 })
    });
    assert.equal(pollRes.status, 200);
    const { commands: polled } = await pollRes.json();
    assert.equal(polled.length, 1);
    assert.equal(polled[0].id, createdCmd.id);

    const ackEventRes = await fetch(`${baseUrl}/v1/device/me/events`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({
        eventId: uniqueValue('e2e-ack', randomUUID()),
        eventType: 'COMMAND_ACKNOWLEDGED',
        occurredAt: new Date().toISOString(),
        payload: { commandId: createdCmd.id }
      })
    });
    assert.equal(ackEventRes.status, 201);
    const ackEventBody = await ackEventRes.json();
    context.track(context.ids.eventIds, ackEventBody.event.id);
    assert.equal(ackEventBody.command.status, CommandStatus.ACKNOWLEDGED);

    const resultRes = await fetch(
      `${baseUrl}/v1/device/me/commands/${createdCmd.id}/result`,
      {
        method: 'POST',
        headers: deviceHeaders,
        body: JSON.stringify({
          status: 'SUCCEEDED',
          result: { actualState: 'ON' }
        })
      }
    );
    assert.equal(resultRes.status, 200);
    assert.equal((await resultRes.json()).command.status, CommandStatus.SUCCEEDED);

    // 8. SGM consulta comando e eventos
    const getCmdRes = await fetch(
      `${baseUrl}/v1/sgm/devices/${device.id}/commands/${createdCmd.id}`,
      { headers: sgmHeaders }
    );
    assert.equal(getCmdRes.status, 200);
    assert.equal((await getCmdRes.json()).command.status, CommandStatus.SUCCEEDED);

    const listEventsRes = await fetch(
      `${baseUrl}/v1/sgm/devices/${device.id}/events?limit=10`,
      { headers: sgmHeaders }
    );
    assert.equal(listEventsRes.status, 200);
    assert.equal((await listEventsRes.json()).events.length, 1);

    // 9. SGM desativa dispositivo -> ESP32 bloqueado; reativa e revoga credencial -> 401
    const disableRes = await fetch(`${baseUrl}/v1/sgm/devices/${device.id}/disable`, {
      method: 'POST',
      headers: sgmHeaders,
      body: JSON.stringify({ reasonCode: 'MAINTENANCE' })
    });
    assert.equal(disableRes.status, 200);

    const disabledEventRes = await fetch(`${baseUrl}/v1/device/me/events`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({
        eventId: uniqueValue('e2e-dis', randomUUID()),
        eventType: 'HEARTBEAT',
        occurredAt: new Date().toISOString()
      })
    });
    assert.equal(disabledEventRes.status, 403);

    const revokeRes = await fetch(
      `${baseUrl}/v1/sgm/devices/${device.id}/credentials/${enrollBody1.credentialId}/revoke`,
      {
        method: 'POST',
        headers: sgmHeaders,
        body: JSON.stringify({ reasonCode: 'LOST_HARDWARE' })
      }
    );
    assert.equal(revokeRes.status, 200);

    const revokedPollRes = await fetch(`${baseUrl}/v1/device/me/commands/poll`, {
      method: 'POST',
      headers: deviceHeaders
    });
    assert.equal(revokedPollRes.status, 401);
  });
});
