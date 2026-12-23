import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceStatus, ServiceClientStatus } from '../../src/generated/prisma/enums.ts';
import { createDeviceAuthService } from '../../src/modules/devices/device-auth.service.js';
import { createDeviceEnrollmentService } from '../../src/modules/devices/device-enrollment.service.js';
import { createDeviceLifecycleService } from '../../src/modules/devices/device-lifecycle.service.js';
import { SGM_SCOPES } from '../../src/modules/security/scopes.js';
import { createServiceAuthService } from '../../src/modules/security/service-auth.service.js';
import { generateOpaqueSecret, hashSecret } from '../../src/shared/utils/crypto.js';

const storeId = '11111111-1111-4111-8111-111111111111';
const sectorId = '22222222-2222-4222-8222-222222222222';
const deviceId = '33333333-3333-4333-8333-333333333333';
const serviceClientId = '44444444-4444-4444-8444-444444444444';
const serviceCredentialId = '55555555-5555-4555-8555-555555555555';
const enrollmentId = '66666666-6666-4666-8666-666666666666';
const deviceCredentialId = '77777777-7777-4777-8777-777777777777';

function makeDeviceSecurityPrisma({
  deviceStatus = DeviceStatus.PROVISIONING,
  auditError = null
} = {}) {
  let currentNow = new Date('2026-12-23T12:00:00.000Z');
  const device = {
    id: deviceId,
    deviceUid: 'esp32-001',
    name: 'Relé Principal',
    function: 'LIGHTING',
    status: deviceStatus,
    firmwareVersion: '1.0.0',
    sectorId,
    lastSeenAt: null,
    storeId
  };
  const serviceClient = {
    id: serviceClientId,
    clientId: 'sgm',
    name: 'SGM',
    status: ServiceClientStatus.ACTIVE,
    scopes: [
      SGM_SCOPES.DEVICES_PROVISION,
      SGM_SCOPES.DEVICES_ACTIVATE,
      SGM_SCOPES.DEVICES_DISABLE,
      SGM_SCOPES.CREDENTIALS_REVOKE
    ]
  };
  const serviceCred = {
    id: serviceCredentialId,
    serviceClientId,
    secretHash: hashSecret(generateOpaqueSecret(32)),
    createdAt: currentNow,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null
  };
  const grant = {
    serviceClientId,
    storeId,
    scopes: [...serviceClient.scopes]
  };
  const enrollments = new Map();
  const credentials = new Map();
  const auditEvents = [];

  const prisma = {
    deviceRow: device,
    enrollments,
    credentials,
    auditEvents,
    setNow(nextDate) {
      currentNow = nextDate;
    },
    serviceClient: {
      async findUnique({ where }) {
        return where.id === serviceClient.id ? serviceClient : null;
      }
    },
    serviceCredential: {
      async findUnique({ where }) {
        return where.secretHash === serviceCred.secretHash
          ? { ...serviceCred, serviceClient }
          : null;
      }
    },
    serviceStoreGrant: {},
    device: {
      async findUnique({ where }) {
        if (where.id !== device.id) return null;
        return { ...device, sector: { storeId } };
      },
      async update({ where, data }) {
        assert.equal(where.id, device.id);
        Object.assign(device, data);
        return { ...device };
      }
    },
    deviceEnrollment: {
      async findUnique({ where }) {
        if (where.id) return enrollments.get(where.id) ?? null;
        return [...enrollments.values()].find((item) => item.tokenHash === where.tokenHash) ?? null;
      },
      async create({ data }) {
        const row = {
          id: enrollmentId,
          consumedAt: null,
          consumedCredentialId: null,
          revokedAt: null,
          createdAt: currentNow,
          ...data
        };
        enrollments.set(row.id, row);
        return { ...row };
      },
      async update({ where, data }) {
        const row = enrollments.get(where.id);
        Object.assign(row, data);
        return { ...row };
      }
    },
    deviceCredential: {
      async findUnique({ where }) {
        if (where.id) {
          const cred = credentials.get(where.id);
          return cred ? { ...cred, device: { ...device } } : null;
        }
        const cred = [...credentials.values()].find((item) => item.secretHash === where.secretHash);
        return cred ? { ...cred, device: { ...device } } : null;
      },
      async findFirst({ where }) {
        return (
          [...credentials.values()].find(
            (item) => item.deviceId === where.deviceId && item.revokedAt === null
          ) ?? null
        );
      },
      async count({ where }) {
        return [...credentials.values()].filter(
          (item) => item.deviceId === where.deviceId && item.revokedAt === null
        ).length;
      },
      async create({ data }) {
        if ([...credentials.values()].some((item) => item.secretHash === data.secretHash)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = {
          id: deviceCredentialId,
          createdAt: currentNow,
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: null,
          ...data
        };
        credentials.set(row.id, row);
        return { ...row };
      },
      async update({ where, data }) {
        const row = credentials.get(where.id);
        Object.assign(row, data);
        return { ...row };
      },
      async updateMany({ where, data }) {
        const row = credentials.get(where.id);
        if (row) {
          row.lastUsedAt = data.lastUsedAt;
          return { count: 1 };
        }
        return { count: 0 };
      }
    },
    securityAuditEvent: {
      async create({ data }) {
        if (auditError) throw auditError;
        const row = { id: `audit-${auditEvents.length + 1}`, ...data };
        auditEvents.push(row);
        return row;
      }
    },
    async $queryRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('clock_timestamp()')) {
        return [{ now: currentNow }];
      }
      if (sql.includes('FROM "service_clients"')) {
        return values[0] === serviceClient.id ? [serviceClient] : [];
      }
      if (sql.includes('FROM "service_credentials"')) {
        return values[0] === serviceCred.id ? [serviceCred] : [];
      }
      if (sql.includes('FROM "service_store_grants"')) {
        return values[0] === serviceClient.id && values[1] === storeId ? [grant] : [];
      }
      if (sql.includes('FROM "devices"')) {
        return values[0] === device.id ? [{ ...device }] : [];
      }
      if (sql.includes('FROM "device_enrollments"')) {
        const row = enrollments.get(values[0]);
        return row ? [{ ...row }] : [];
      }
      if (sql.includes('FROM "device_credentials"')) {
        const row = credentials.get(values[0]);
        return row ? [{ ...row }] : [];
      }
      return [];
    },
    async $transaction(callback) {
      const prevDevice = { ...device };
      const prevEnrollments = new Map([...enrollments.entries()].map(([k, v]) => [k, { ...v }]));
      const prevCredentials = new Map([...credentials.entries()].map(([k, v]) => [k, { ...v }]));
      try {
        return await callback(prisma);
      } catch (error) {
        Object.assign(device, prevDevice);
        enrollments.clear();
        for (const [k, v] of prevEnrollments) enrollments.set(k, v);
        credentials.clear();
        for (const [k, v] of prevCredentials) credentials.set(k, v);
        throw error;
      }
    }
  };

  return prisma;
}

test('enrollment is idempotent across retries and rejects different secrets, expiration, and revoked credentials', async () => {
  const prisma = makeDeviceSecurityPrisma();
  const serviceAuthService = createServiceAuthService(prisma);
  const enrollmentService = createDeviceEnrollmentService(prisma, {
    serviceAuthService,
    ttlHours: 24
  });
  const lifecycleService = createDeviceLifecycleService(prisma, { serviceAuthService });
  const deviceAuthService = createDeviceAuthService(prisma);

  const issued = await enrollmentService.issueEnrollment({
    deviceId,
    serviceClientId,
    serviceCredentialId
  });
  assert.equal(prisma.auditEvents.at(-1).action, 'DEVICE_ENROLLMENT_ISSUED');

  const deviceSecret = generateOpaqueSecret(32);
  const firstConsume = await enrollmentService.consumeEnrollment({
    enrollmentToken: issued.enrollmentToken,
    deviceSecret
  });
  assert.equal(firstConsume.idempotent, false);
  assert.equal(firstConsume.credentialId, deviceCredentialId);
  assert.equal(prisma.auditEvents.at(-1).action, 'DEVICE_ENROLLMENT_CONSUMED');

  // Dispositivo ainda em PROVISIONING não pode autenticar rotas operacionais
  await assert.rejects(deviceAuthService.authenticate({ deviceSecret }), {
    code: 'DEVICE_NOT_ACTIVE',
    statusCode: 403
  });

  // Repetição idêntica após expiração do enrollment confirma consumo anterior sem criar outra credencial
  prisma.setNow(new Date('2026-12-25T13:00:00.000Z'));
  const retryAfterExpiry = await enrollmentService.consumeEnrollment({
    enrollmentToken: issued.enrollmentToken,
    deviceSecret
  });
  assert.equal(retryAfterExpiry.idempotent, true);
  assert.equal(prisma.credentials.size, 1);

  // Token reutilizado com segredo diferente gera conflito
  await assert.rejects(
    enrollmentService.consumeEnrollment({
      enrollmentToken: issued.enrollmentToken,
      deviceSecret: generateOpaqueSecret(32)
    }),
    { code: 'DEVICE_ENROLLMENT_CONFLICT', statusCode: 409 }
  );

  // Ativação permite autenticação operacional; desativação bloqueia sem revogar credencial
  await lifecycleService.activate({ deviceId, serviceClientId, serviceCredentialId });
  const authed = await deviceAuthService.authenticate({ deviceSecret });
  assert.equal(authed.device.id, deviceId);

  await lifecycleService.disable({ deviceId, serviceClientId, serviceCredentialId });
  assert.equal(prisma.credentials.get(deviceCredentialId).revokedAt, null);
  await assert.rejects(deviceAuthService.authenticate({ deviceSecret }), {
    code: 'DEVICE_NOT_ACTIVE',
    statusCode: 403
  });

  // Reativação com a mesma credencial preservada volta a autenticar
  await lifecycleService.activate({ deviceId, serviceClientId, serviceCredentialId });
  await deviceAuthService.authenticate({ deviceSecret });

  // Revogação é irreversível, move dispositivo sem credencial ativa para PROVISIONING e bloqueia replay
  const revoked = await lifecycleService.revokeCredential({
    deviceId,
    credentialId: deviceCredentialId,
    serviceClientId,
    serviceCredentialId
  });
  assert.equal(revoked.device.status, DeviceStatus.PROVISIONING);
  assert.equal(prisma.deviceRow.status, DeviceStatus.PROVISIONING);
  await assert.rejects(
    enrollmentService.consumeEnrollment({
      enrollmentToken: issued.enrollmentToken,
      deviceSecret
    }),
    { code: 'DEVICE_CREDENTIAL_REVOKED', statusCode: 409 }
  );
  await assert.rejects(
    lifecycleService.activate({ deviceId, serviceClientId, serviceCredentialId }),
    { code: 'DEVICE_CREDENTIAL_REQUIRED', statusCode: 409 }
  );
});

test('rolls back enrollment consumption Fail-Closed if audit fails', async () => {
  const prisma = makeDeviceSecurityPrisma();
  const enrollmentService = createDeviceEnrollmentService(prisma);
  const issued = await enrollmentService.issueEnrollment({
    deviceId,
    serviceClientId,
    serviceCredentialId
  });

  const failingAuditEnrollmentService = createDeviceEnrollmentService(prisma, {
    auditService: {
      async record() {
        throw new Error('audit db failure');
      }
    }
  });

  await assert.rejects(
    failingAuditEnrollmentService.consumeEnrollment({
      enrollmentToken: issued.enrollmentToken,
      deviceSecret: generateOpaqueSecret(32)
    }),
    /audit db failure/
  );
  assert.equal(prisma.credentials.size, 0);
  assert.equal(prisma.enrollments.get(enrollmentId).consumedAt, null);
});
