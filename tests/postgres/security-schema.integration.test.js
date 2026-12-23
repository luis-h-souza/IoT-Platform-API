import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import {
  SecurityActorType,
  SecurityAuditOutcome,
  ServiceClientStatus
} from '../../src/generated/prisma/enums.ts';
import { createDeviceService } from '../../src/modules/devices/device.service.js';
import { createSectorService } from '../../src/modules/sectors/sector.service.js';
import { createStoreService } from '../../src/modules/stores/store.service.js';
import {
  assertPrismaCode,
  createIntegrationContext,
  disconnectIntegrationDatabase,
  prisma,
  uniqueValue
} from './support.js';

const context = createIntegrationContext();
const storeService = createStoreService(prisma);
const sectorService = createSectorService(prisma);
const deviceService = createDeviceService(prisma);

async function createDeviceFixture() {
  const store = await storeService.create({
    name: 'Loja segurança',
    externalId: uniqueValue('sec-store', randomUUID())
  });
  context.track(context.ids.storeIds, store.id);

  const sector = await sectorService.create({ storeId: store.id, name: 'Iluminação' });
  context.track(context.ids.sectorIds, sector.id);

  const device = await deviceService.create({
    deviceUid: uniqueValue('sec-esp32', randomUUID()),
    name: 'ESP32 Segurança',
    function: 'LIGHTING',
    sectorId: sector.id
  });
  context.track(context.ids.deviceIds, device.id);

  return { store, sector, device };
}

async function createServiceClientFixture() {
  const client = await prisma.serviceClient.create({
    data: {
      clientId: uniqueValue('sgm-client', randomUUID()),
      name: 'SGM Integration',
      status: ServiceClientStatus.ACTIVE,
      scopes: ['devices:read', 'devices:provision']
    }
  });
  context.track(context.ids.serviceClientIds, client.id);
  return client;
}

after(async () => {
  try {
    await context.cleanup();
  } finally {
    await disconnectIntegrationDatabase();
  }
});

test('PostgreSQL: impõe unicidade e ON DELETE RESTRICT em ServiceClient, ServiceCredential e ServiceStoreGrant', async () => {
  const { store } = await createDeviceFixture();
  const client = await createServiceClientFixture();
  const secretHash = uniqueValue('service-secret-hash', randomUUID());

  const credential = await prisma.serviceCredential.create({
    data: {
      serviceClientId: client.id,
      secretHash
    }
  });
  context.track(context.ids.serviceCredentialIds, credential.id);

  const grant = await prisma.serviceStoreGrant.create({
    data: {
      serviceClientId: client.id,
      storeId: store.id,
      scopes: ['devices:read']
    }
  });
  context.track(context.ids.serviceStoreGrants, {
    serviceClientId: grant.serviceClientId,
    storeId: grant.storeId
  });

  await assert.rejects(
    prisma.serviceClient.create({
      data: {
        clientId: client.clientId,
        name: 'Duplicado',
        scopes: []
      }
    }),
    (error) => assertPrismaCode(error, 'P2002')
  );

  await assert.rejects(
    prisma.serviceCredential.create({
      data: {
        serviceClientId: client.id,
        secretHash
      }
    }),
    (error) => assertPrismaCode(error, 'P2002')
  );

  await assert.rejects(
    prisma.serviceStoreGrant.create({
      data: {
        serviceClientId: client.id,
        storeId: store.id,
        scopes: ['devices:read']
      }
    }),
    (error) => assertPrismaCode(error, 'P2002')
  );

  await assert.rejects(
    prisma.serviceClient.delete({ where: { id: client.id } }),
    (error) => assertPrismaCode(error, 'P2003')
  );

  await assert.rejects(
    prisma.store.delete({ where: { id: store.id } }),
    (error) => assertPrismaCode(error, 'P2003')
  );
});

test('PostgreSQL: impõe CHECK e restrições em DeviceEnrollment e DeviceCredential', async () => {
  const { device } = await createDeviceFixture();
  const client = await createServiceClientFixture();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60_000);

  const credential = await prisma.deviceCredential.create({
    data: {
      deviceId: device.id,
      secretHash: uniqueValue('device-secret-hash', randomUUID())
    }
  });
  context.track(context.ids.deviceCredentialIds, credential.id);

  // Violação CHECK: consumedAt preenchido sem consumedCredentialId
  await assert.rejects(
    prisma.deviceEnrollment.create({
      data: {
        deviceId: device.id,
        tokenHash: uniqueValue('chk-only-date', randomUUID()),
        expiresAt,
        consumedAt: new Date()
      }
    }),
    (error) => /device_enrollments_consumed_consistency_chk/.test(error.message)
  );

  // Violação CHECK: consumedCredentialId preenchido sem consumedAt
  await assert.rejects(
    prisma.deviceEnrollment.create({
      data: {
        deviceId: device.id,
        tokenHash: uniqueValue('chk-only-cred', randomUUID()),
        expiresAt,
        consumedCredentialId: credential.id
      }
    }),
    (error) => /device_enrollments_consumed_consistency_chk/.test(error.message)
  );

  const tokenHash = uniqueValue('enrollment-token-hash', randomUUID());
  const enrollment = await prisma.deviceEnrollment.create({
    data: {
      deviceId: device.id,
      tokenHash,
      expiresAt,
      consumedAt: new Date(),
      consumedCredentialId: credential.id,
      createdByServiceClientId: client.id
    }
  });
  context.track(context.ids.deviceEnrollmentIds, enrollment.id);

  // Unicidade de tokenHash e consumedCredentialId
  await assert.rejects(
    prisma.deviceEnrollment.create({
      data: {
        deviceId: device.id,
        tokenHash,
        expiresAt
      }
    }),
    (error) => assertPrismaCode(error, 'P2002')
  );

  await assert.rejects(
    prisma.deviceEnrollment.create({
      data: {
        deviceId: device.id,
        tokenHash: uniqueValue('other-token', randomUUID()),
        expiresAt,
        consumedAt: new Date(),
        consumedCredentialId: credential.id
      }
    }),
    (error) => assertPrismaCode(error, 'P2002')
  );

  // ON DELETE RESTRICT protege DeviceCredential e ServiceClient referenciados
  await assert.rejects(
    prisma.deviceCredential.delete({ where: { id: credential.id } }),
    (error) => assertPrismaCode(error, 'P2003')
  );
  await assert.rejects(
    prisma.serviceClient.delete({ where: { id: client.id } }),
    (error) => assertPrismaCode(error, 'P2003')
  );
});

test('PostgreSQL: security_audit_events é append-only e bloqueia UPDATE e DELETE', async () => {
  const auditEvent = await prisma.securityAuditEvent.create({
    data: {
      actorType: SecurityActorType.SYSTEM,
      actorId: 'test-runner',
      action: 'SECURITY_SCHEMA_VERIFIED',
      outcome: SecurityAuditOutcome.SUCCESS,
      resourceType: 'DeviceEnrollment',
      resourceId: context.runId,
      metadata: { scope: 'postgres-integration-test' }
    }
  });

  assert.ok(auditEvent.id);
  assert.ok(auditEvent.occurredAt instanceof Date);

  await assert.rejects(
    prisma.securityAuditEvent.update({
      where: { id: auditEvent.id },
      data: { action: 'TAMPERED' }
    }),
    (error) => /security_audit_events is append-only/.test(error.message)
  );

  await assert.rejects(
    prisma.securityAuditEvent.delete({
      where: { id: auditEvent.id }
    }),
    (error) => /security_audit_events is append-only/.test(error.message)
  );
});
