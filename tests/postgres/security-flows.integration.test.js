import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import {
  DeviceStatus,
  SecurityActorType,
  ServiceClientStatus
} from '../../src/generated/prisma/enums.ts';
import { createDeviceCommandService } from '../../src/modules/commands/command.service.js';
import { createDeviceAuthService } from '../../src/modules/devices/device-auth.service.js';
import { createDeviceEnrollmentService } from '../../src/modules/devices/device-enrollment.service.js';
import { createDeviceLifecycleService } from '../../src/modules/devices/device-lifecycle.service.js';
import { createDeviceService } from '../../src/modules/devices/device.service.js';
import { createDeviceEventService } from '../../src/modules/events/event.service.js';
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
const deviceService = createDeviceService(prisma);
const commandService = createDeviceCommandService(prisma);
const eventService = createDeviceEventService(prisma);
const serviceAuthService = createServiceAuthService(prisma);
const deviceAuthService = createDeviceAuthService(prisma);
const enrollmentService = createDeviceEnrollmentService(prisma, { serviceAuthService });
const lifecycleService = createDeviceLifecycleService(prisma, { serviceAuthService });

async function createStoreAndDevice() {
  const store = await storeService.create({
    name: 'Loja Segurança Real',
    externalId: uniqueValue('sec-flow-store', randomUUID())
  });
  context.track(context.ids.storeIds, store.id);

  const sector = await sectorService.create({ storeId: store.id, name: 'Iluminação' });
  context.track(context.ids.sectorIds, sector.id);

  const device = await deviceService.create({
    deviceUid: uniqueValue('sec-flow-esp32', randomUUID()),
    name: 'Controlador Segurança',
    function: 'LIGHTING',
    sectorId: sector.id
  });
  context.track(context.ids.deviceIds, device.id);

  return { store, sector, device };
}

async function createSgmClient({
  globalScopes = [
    SGM_SCOPES.DEVICES_READ,
    SGM_SCOPES.DEVICES_PROVISION,
    SGM_SCOPES.DEVICES_ACTIVATE,
    SGM_SCOPES.DEVICES_DISABLE,
    SGM_SCOPES.CREDENTIALS_REVOKE
  ],
  storeId,
  storeScopes
} = {}) {
  const clientSecret = generateOpaqueSecret(32);
  const client = await prisma.serviceClient.create({
    data: {
      clientId: uniqueValue('sgm-flow-client', randomUUID()),
      name: 'SGM Flow Client',
      status: ServiceClientStatus.ACTIVE,
      scopes: globalScopes
    }
  });
  context.track(context.ids.serviceClientIds, client.id);

  const credential = await prisma.serviceCredential.create({
    data: {
      serviceClientId: client.id,
      secretHash: hashSecret(clientSecret)
    }
  });
  context.track(context.ids.serviceCredentialIds, credential.id);

  if (storeId && storeScopes) {
    await serviceAuthService.upsertStoreGrant({
      serviceClientId: client.id,
      storeId,
      scopes: storeScopes,
      actorType: SecurityActorType.SYSTEM,
      actorId: 'integration-test'
    });
    context.track(context.ids.serviceStoreGrants, {
      serviceClientId: client.id,
      storeId
    });
  }

  return { client, credential, clientSecret };
}

after(async () => {
  try {
    await context.cleanup();
  } finally {
    await disconnectIntegrationDatabase();
  }
});

test('PostgreSQL: rotação de credencial SGM mantém sobreposição de até 24h e revogação é imediata', async () => {
  const { client, credential, clientSecret } = await createSgmClient();

  const initialAuth = await serviceAuthService.authenticate({
    clientId: client.clientId,
    clientSecret
  });
  assert.equal(initialAuth.credential.id, credential.id);

  const rotated = await serviceAuthService.rotateCredential({
    serviceClientId: client.id,
    overlapHours: 24,
    actorType: SecurityActorType.SYSTEM,
    actorId: 'integration-test'
  });
  context.track(context.ids.serviceCredentialIds, rotated.credentialId);

  // Ambas credenciais autenticam durante a janela de sobreposição
  await serviceAuthService.authenticate({ clientId: client.clientId, clientSecret });
  await serviceAuthService.authenticate({
    clientId: client.clientId,
    clientSecret: rotated.clientSecret
  });

  const oldCredRow = await prisma.serviceCredential.findUnique({ where: { id: credential.id } });
  assert.ok(oldCredRow.expiresAt instanceof Date);
  assert.ok(oldCredRow.expiresAt.getTime() <= Date.now() + 24 * 3600_000 + 5_000);

  // Revogação antecipada da antiga bloqueia imediatamente e preserva a nova
  await serviceAuthService.revokeCredential({
    serviceClientId: client.id,
    credentialId: credential.id,
    reasonCode: 'ROTATION_COMPLETED',
    actorType: SecurityActorType.SYSTEM,
    actorId: 'integration-test'
  });

  await assert.rejects(
    serviceAuthService.authenticate({ clientId: client.clientId, clientSecret }),
    { code: 'SERVICE_AUTH_INVALID', statusCode: 401 }
  );

  const newAuth = await serviceAuthService.authenticate({
    clientId: client.clientId,
    clientSecret: rotated.clientSecret
  });
  assert.equal(newAuth.credential.id, rotated.credentialId);

  const audits = await prisma.securityAuditEvent.findMany({
    where: { resourceId: { in: [credential.id, rotated.credentialId] } }
  });
  assert.ok(audits.some((event) => event.action === 'SERVICE_CREDENTIAL_ROTATED'));
  assert.ok(audits.some((event) => event.action === 'SERVICE_CREDENTIAL_REVOKED'));
});

test('PostgreSQL: autorização SGM avalia scopesGlobais ∩ grantDaLoja e resolve loja pelo banco', async () => {
  const { store: storeA, device: deviceInStoreA } = await createStoreAndDevice();
  const { store: storeB, device: deviceInStoreB } = await createStoreAndDevice();

  const { client, credential } = await createSgmClient({
    globalScopes: [SGM_SCOPES.DEVICES_READ, SGM_SCOPES.DEVICES_PROVISION],
    storeId: storeA.id,
    storeScopes: [SGM_SCOPES.DEVICES_READ]
  });

  const ok = await serviceAuthService.authorizeDeviceAccess({
    serviceClientId: client.id,
    serviceCredentialId: credential.id,
    deviceId: deviceInStoreA.id,
    expectedStoreId: storeA.id,
    requiredScopes: [SGM_SCOPES.DEVICES_READ]
  });
  assert.equal(ok.storeId, storeA.id);

  // Tem devices:provision global, mas não no grant da Loja A
  await assert.rejects(
    serviceAuthService.authorizeDeviceAccess({
      serviceClientId: client.id,
      serviceCredentialId: credential.id,
      deviceId: deviceInStoreA.id,
      requiredScopes: [SGM_SCOPES.DEVICES_PROVISION]
    }),
    { code: 'SERVICE_SCOPE_DENIED', statusCode: 403 }
  );

  // Dispositivo pertence à Loja B (sem grant), mesmo informando Loja A na URL
  await assert.rejects(
    serviceAuthService.authorizeDeviceAccess({
      serviceClientId: client.id,
      serviceCredentialId: credential.id,
      deviceId: deviceInStoreB.id,
      expectedStoreId: storeA.id,
      requiredScopes: [SGM_SCOPES.DEVICES_READ]
    }),
    { code: 'SERVICE_SCOPE_DENIED', statusCode: 403 }
  );
});

test('PostgreSQL: consumo concorrente idempotente de enrollment cria uma única credencial e rejeita segredo divergente', async () => {
  const { store, device } = await createStoreAndDevice();
  const { client, credential } = await createSgmClient({
    storeId: store.id,
    storeScopes: [SGM_SCOPES.DEVICES_PROVISION]
  });

  const issued = await enrollmentService.issueEnrollment({
    deviceId: device.id,
    serviceClientId: client.id,
    serviceCredentialId: credential.id
  });
  context.track(context.ids.deviceEnrollmentIds, issued.enrollmentId);

  const deviceSecret = generateOpaqueSecret(32);
  const [left, right] = await Promise.all([
    enrollmentService.consumeEnrollment({
      enrollmentToken: issued.enrollmentToken,
      deviceSecret
    }),
    enrollmentService.consumeEnrollment({
      enrollmentToken: issued.enrollmentToken,
      deviceSecret
    })
  ]);
  context.track(context.ids.deviceCredentialIds, left.credentialId);

  assert.equal(left.credentialId, right.credentialId);
  assert.equal([left, right].filter((item) => !item.idempotent).length, 1);
  assert.equal([left, right].filter((item) => item.idempotent).length, 1);

  const creds = await prisma.deviceCredential.findMany({ where: { deviceId: device.id } });
  assert.equal(creds.length, 1);

  // Repetição idêntica após expiração confirma consumo sem criar credencial nova
  await prisma.deviceEnrollment.update({
    where: { id: issued.enrollmentId },
    data: { expiresAt: new Date(Date.now() - 60_000) }
  });
  const afterExpiry = await enrollmentService.consumeEnrollment({
    enrollmentToken: issued.enrollmentToken,
    deviceSecret
  });
  assert.equal(afterExpiry.idempotent, true);
  assert.equal(afterExpiry.credentialId, left.credentialId);

  // Segredo diferente gera conflito
  await assert.rejects(
    enrollmentService.consumeEnrollment({
      enrollmentToken: issued.enrollmentToken,
      deviceSecret: generateOpaqueSecret(32)
    }),
    { code: 'DEVICE_ENROLLMENT_CONFLICT', statusCode: 409 }
  );
});

test('PostgreSQL: ciclo de vida explícito (activate, disable, revokeCredential) controla operações do ESP32', async () => {
  const { store, device } = await createStoreAndDevice();
  const { client, credential: sgmCred } = await createSgmClient({
    storeId: store.id,
    storeScopes: [
      SGM_SCOPES.DEVICES_PROVISION,
      SGM_SCOPES.DEVICES_ACTIVATE,
      SGM_SCOPES.DEVICES_DISABLE,
      SGM_SCOPES.CREDENTIALS_REVOKE
    ]
  });

  // Sem credencial não ativa
  await assert.rejects(
    lifecycleService.activate({
      deviceId: device.id,
      serviceClientId: client.id,
      serviceCredentialId: sgmCred.id
    }),
    { code: 'DEVICE_CREDENTIAL_REQUIRED', statusCode: 409 }
  );

  // Enrollment
  const issued = await enrollmentService.issueEnrollment({
    deviceId: device.id,
    serviceClientId: client.id,
    serviceCredentialId: sgmCred.id
  });
  context.track(context.ids.deviceEnrollmentIds, issued.enrollmentId);

  const deviceSecret = generateOpaqueSecret(32);
  const consumed = await enrollmentService.consumeEnrollment({
    enrollmentToken: issued.enrollmentToken,
    deviceSecret
  });
  context.track(context.ids.deviceCredentialIds, consumed.credentialId);

  // Em PROVISIONING bloqueia auth, polling e ingestão de eventos
  await assert.rejects(deviceAuthService.authenticate({ deviceSecret }), {
    code: 'DEVICE_NOT_ACTIVE',
    statusCode: 403
  });
  await assert.rejects(
    eventService.ingest(device.id, {
      eventId: uniqueValue('prov-hb', randomUUID()),
      eventType: 'HEARTBEAT',
      occurredAt: new Date().toISOString()
    }),
    { code: 'DEVICE_NOT_ACTIVE', statusCode: 403 }
  );

  // Ativação libera auth, polling e eventos
  const activated = await lifecycleService.activate({
    deviceId: device.id,
    serviceClientId: client.id,
    serviceCredentialId: sgmCred.id
  });
  assert.equal(activated.device.status, DeviceStatus.ACTIVE);
  await deviceAuthService.authenticate({ deviceSecret });

  const cmd = await commandService.create({
    deviceId: device.id,
    commandType: 'LIGHTING_SET',
    payload: { state: 'ON' },
    idempotencyKey: uniqueValue('life-cmd', randomUUID()),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString()
  });
  context.track(context.ids.commandIds, cmd.id);
  const claimed = await commandService.claimForPolling(device.id);
  assert.equal(claimed.length, 1);

  // Desativação bloqueia ACK, auth e eventos, mas preserva a credencial para reativação
  const disabled = await lifecycleService.disable({
    deviceId: device.id,
    serviceClientId: client.id,
    serviceCredentialId: sgmCred.id,
    reasonCode: 'MAINTENANCE'
  });
  assert.equal(disabled.device.status, DeviceStatus.DISABLED);

  await assert.rejects(deviceAuthService.authenticate({ deviceSecret }), {
    code: 'DEVICE_NOT_ACTIVE',
    statusCode: 403
  });
  await assert.rejects(
    commandService.acknowledge({ commandId: cmd.id, deviceId: device.id }),
    { code: 'DEVICE_NOT_ACTIVE', statusCode: 403 }
  );
  await assert.rejects(
    eventService.ingest(device.id, {
      eventId: uniqueValue('dis-hb', randomUUID()),
      eventType: 'HEARTBEAT',
      occurredAt: new Date().toISOString()
    }),
    { code: 'DEVICE_NOT_ACTIVE', statusCode: 403 }
  );

  // Reativação com a mesma credencial funciona
  await lifecycleService.activate({
    deviceId: device.id,
    serviceClientId: client.id,
    serviceCredentialId: sgmCred.id
  });
  const authedAgain = await deviceAuthService.authenticate({ deviceSecret });
  assert.equal(authedAgain.credential.id, consumed.credentialId);

  // Revogação retorna dispositivo sem credencial ativa para PROVISIONING e exige novo enrollment
  const revoked = await lifecycleService.revokeCredential({
    deviceId: device.id,
    credentialId: consumed.credentialId,
    serviceClientId: client.id,
    serviceCredentialId: sgmCred.id,
    reasonCode: 'HARDWARE_REPLACED'
  });
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.device.status, DeviceStatus.PROVISIONING);

  await assert.rejects(deviceAuthService.authenticate({ deviceSecret }), {
    code: 'DEVICE_AUTH_INVALID',
    statusCode: 401
  });
  await assert.rejects(
    enrollmentService.consumeEnrollment({
      enrollmentToken: issued.enrollmentToken,
      deviceSecret
    }),
    { code: 'DEVICE_CREDENTIAL_REVOKED', statusCode: 409 }
  );

  // Novo enrollment agora pode ser emitido normalmente
  const reIssued = await enrollmentService.issueEnrollment({
    deviceId: device.id,
    serviceClientId: client.id,
    serviceCredentialId: sgmCred.id
  });
  context.track(context.ids.deviceEnrollmentIds, reIssued.enrollmentId);
  assert.ok(reIssued.enrollmentId);
});
