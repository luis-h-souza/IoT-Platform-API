import {
  DeviceStatus,
  SecurityActorType,
  SecurityAuditOutcome
} from '../../generated/prisma/enums.ts';
import { ServiceError } from '../../shared/errors/service-error.js';
import { createSecurityAuditService } from '../security/audit.service.js';
import { lockDeviceCredential } from '../security/lock-helpers.js';
import { SGM_SCOPES } from '../security/scopes.js';
import { createServiceAuthService } from '../security/service-auth.service.js';
import {
  deviceLifecycleTransitionSchema,
  revokeDeviceCredentialSchema
} from './device-lifecycle.schema.js';

export function createDeviceLifecycleService(
  prisma,
  {
    serviceAuthService = createServiceAuthService(prisma),
    auditService = createSecurityAuditService(prisma)
  } = {}
) {
  if (!prisma?.device || !prisma?.deviceCredential) {
    throw new TypeError('A Prisma Client instance deve ser fornecida.');
  }

  return Object.freeze({
    async activate(input) {
      const data = deviceLifecycleTransitionSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const { device, storeId, dbNow } = await serviceAuthService.authorizeDeviceAccess(
            {
              serviceClientId: data.serviceClientId,
              serviceCredentialId: data.serviceCredentialId,
              deviceId: data.deviceId,
              expectedStoreId: data.expectedStoreId,
              requiredScopes: [SGM_SCOPES.DEVICES_ACTIVATE],
              lockDeviceMode: 'UPDATE',
              requestId: data.requestId
            },
            { transaction }
          );

          const validCredential = await transaction.deviceCredential.findFirst({
            where: {
              deviceId: device.id,
              revokedAt: null,
              OR: [{ expiresAt: null }, { expiresAt: { gt: dbNow } }]
            },
            select: { id: true }
          });

          if (!validCredential) {
            throw new ServiceError(
              'DEVICE_CREDENTIAL_REQUIRED',
              'O dispositivo precisa possuir uma credencial válida e não revogada para ser ativado.',
              409
            );
          }

          if (device.status === DeviceStatus.ACTIVE) {
            return { device, changed: false };
          }

          const updatedDevice = await transaction.device.update({
            where: { id: device.id },
            data: { status: DeviceStatus.ACTIVE }
          });

          await auditService.record(
            {
              actorType: SecurityActorType.SERVICE_CLIENT,
              actorId: data.serviceClientId,
              action: 'DEVICE_ACTIVATED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'Device',
              resourceId: device.id,
              reasonCode: data.reasonCode ?? null,
              requestId: data.requestId,
              metadata: {
                storeId,
                previousStatus: device.status,
                nextStatus: DeviceStatus.ACTIVE
              }
            },
            { transaction }
          );

          return { device: updatedDevice, changed: true };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async disable(input) {
      const data = deviceLifecycleTransitionSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const { device, storeId } = await serviceAuthService.authorizeDeviceAccess(
            {
              serviceClientId: data.serviceClientId,
              serviceCredentialId: data.serviceCredentialId,
              deviceId: data.deviceId,
              expectedStoreId: data.expectedStoreId,
              requiredScopes: [SGM_SCOPES.DEVICES_DISABLE],
              lockDeviceMode: 'UPDATE',
              requestId: data.requestId
            },
            { transaction }
          );

          if (device.status === DeviceStatus.DISABLED) {
            return { device, changed: false };
          }

          // Desativação operacional preserva as credenciais existentes para eventual reativação.
          const updatedDevice = await transaction.device.update({
            where: { id: device.id },
            data: { status: DeviceStatus.DISABLED }
          });

          await auditService.record(
            {
              actorType: SecurityActorType.SERVICE_CLIENT,
              actorId: data.serviceClientId,
              action: 'DEVICE_DISABLED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'Device',
              resourceId: device.id,
              reasonCode: data.reasonCode ?? null,
              requestId: data.requestId,
              metadata: {
                storeId,
                previousStatus: device.status,
                nextStatus: DeviceStatus.DISABLED
              }
            },
            { transaction }
          );

          return { device: updatedDevice, changed: true };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async revokeCredential(input) {
      const data = revokeDeviceCredentialSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const { device, storeId, dbNow } = await serviceAuthService.authorizeDeviceAccess(
            {
              serviceClientId: data.serviceClientId,
              serviceCredentialId: data.serviceCredentialId,
              deviceId: data.deviceId,
              expectedStoreId: data.expectedStoreId,
              requiredScopes: [SGM_SCOPES.CREDENTIALS_REVOKE],
              lockDeviceMode: 'UPDATE',
              requestId: data.requestId
            },
            { transaction }
          );

          const credential = await lockDeviceCredential(transaction, data.credentialId);
          if (!credential || credential.deviceId !== device.id) {
            throw new ServiceError(
              'DEVICE_CREDENTIAL_NOT_FOUND',
              'Credencial não encontrada para este dispositivo.',
              404
            );
          }

          if (credential.revokedAt !== null) {
            return { credential, device, revoked: false };
          }

          const updatedCredential = await transaction.deviceCredential.update({
            where: { id: credential.id },
            data: { revokedAt: dbNow }
          });

          const remainingActive = await transaction.deviceCredential.count({
            where: {
              deviceId: device.id,
              revokedAt: null,
              OR: [{ expiresAt: null }, { expiresAt: { gt: dbNow } }]
            }
          });

          let currentDevice = device;
          if (remainingActive === 0 && device.status !== DeviceStatus.PROVISIONING) {
            currentDevice = await transaction.device.update({
              where: { id: device.id },
              data: { status: DeviceStatus.PROVISIONING }
            });
          }

          await auditService.record(
            {
              actorType: SecurityActorType.SERVICE_CLIENT,
              actorId: data.serviceClientId,
              action: 'DEVICE_CREDENTIAL_REVOKED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'DeviceCredential',
              resourceId: credential.id,
              reasonCode: data.reasonCode ?? null,
              requestId: data.requestId,
              metadata: {
                deviceId: device.id,
                storeId,
                remainingActiveCredentials: remainingActive,
                deviceStatusAfter: currentDevice.status
              }
            },
            { transaction }
          );

          return {
            credential: updatedCredential,
            device: currentDevice,
            revoked: true
          };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    }
  });
}
