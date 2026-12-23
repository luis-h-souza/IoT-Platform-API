import { env } from '../../config/env.js';
import {
  DeviceStatus,
  SecurityActorType,
  SecurityAuditOutcome
} from '../../generated/prisma/enums.ts';
import { ServiceError } from '../../shared/errors/service-error.js';
import {
  constantTimeHashEquals,
  generateOpaqueSecret,
  hashSecret
} from '../../shared/utils/crypto.js';
import { securityLogger } from '../../shared/utils/security-logger.js';
import { createSecurityAuditService } from '../security/audit.service.js';
import {
  getDbNow,
  lockDeviceCredential,
  lockDeviceEnrollment,
  lockDeviceWithStore
} from '../security/lock-helpers.js';
import { SGM_SCOPES } from '../security/scopes.js';
import { createServiceAuthService } from '../security/service-auth.service.js';
import {
  consumeEnrollmentSchema,
  issueEnrollmentSchema,
  revokeEnrollmentSchema
} from './device-enrollment.schema.js';

export function createDeviceEnrollmentService(
  prisma,
  {
    serviceAuthService = createServiceAuthService(prisma),
    auditService = createSecurityAuditService(prisma),
    logger = securityLogger,
    ttlHours = env.DEVICE_ENROLLMENT_TTL_HOURS
  } = {}
) {
  if (!prisma?.deviceEnrollment || !prisma?.deviceCredential || !prisma?.device) {
    throw new TypeError('A Prisma Client instance deve ser fornecida.');
  }

  return Object.freeze({
    async issueEnrollment(input) {
      const data = issueEnrollmentSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const { device, storeId, dbNow } = await serviceAuthService.authorizeDeviceAccess(
            {
              serviceClientId: data.serviceClientId,
              serviceCredentialId: data.serviceCredentialId,
              deviceId: data.deviceId,
              expectedStoreId: data.expectedStoreId,
              requiredScopes: [SGM_SCOPES.DEVICES_PROVISION],
              lockDeviceMode: 'UPDATE',
              requestId: data.requestId
            },
            { transaction }
          );

          if (device.status !== DeviceStatus.PROVISIONING) {
            throw new ServiceError(
              'DEVICE_ENROLLMENT_NOT_ALLOWED',
              'O enrollment só pode ser emitido para dispositivos em PROVISIONING.',
              409
            );
          }

          const enrollmentToken = generateOpaqueSecret(32);
          const tokenHash = hashSecret(enrollmentToken);
          const expiresAt = new Date(dbNow.getTime() + ttlHours * 3600_000);

          const enrollment = await transaction.deviceEnrollment.create({
            data: {
              deviceId: device.id,
              tokenHash,
              expiresAt,
              createdByServiceClientId: data.serviceClientId
            }
          });

          await auditService.record(
            {
              actorType: SecurityActorType.SERVICE_CLIENT,
              actorId: data.serviceClientId,
              action: 'DEVICE_ENROLLMENT_ISSUED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'DeviceEnrollment',
              resourceId: enrollment.id,
              requestId: data.requestId,
              metadata: {
                deviceId: device.id,
                storeId,
                expiresAt: expiresAt.toISOString(),
                ttlHours
              }
            },
            { transaction }
          );

          return {
            enrollmentId: enrollment.id,
            deviceId: device.id,
            expiresAt,
            enrollmentToken
          };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async consumeEnrollment(input) {
      const data = consumeEnrollmentSchema.parse(input);
      const tokenHash = hashSecret(data.enrollmentToken);
      const secretHash = hashSecret(data.deviceSecret);

      const lookup = await prisma.deviceEnrollment.findUnique({
        where: { tokenHash },
        select: { id: true, deviceId: true }
      });

      if (!lookup) {
        logger.warn('device_enrollment_denied', {
          reasonCode: 'TOKEN_INVALID',
          requestId: data.requestId
        });
        throw new ServiceError(
          'DEVICE_ENROLLMENT_TOKEN_INVALID',
          'Token de enrollment inválido.',
          401
        );
      }

      return prisma.$transaction(
        async (transaction) => {
          const device = await lockDeviceWithStore(transaction, lookup.deviceId, 'UPDATE');
          if (!device) {
            throw new ServiceError('DEVICE_NOT_FOUND', 'Dispositivo não encontrado.', 404);
          }

          const enrollment = await lockDeviceEnrollment(transaction, lookup.id);
          if (!enrollment) {
            throw new ServiceError(
              'DEVICE_ENROLLMENT_TOKEN_INVALID',
              'Token de enrollment inválido.',
              401
            );
          }

          const dbNow = await getDbNow(transaction);

          if (enrollment.revokedAt !== null) {
            logger.warn('device_enrollment_denied', {
              reasonCode: 'ENROLLMENT_REVOKED',
              deviceId: device.id,
              enrollmentId: enrollment.id,
              requestId: data.requestId
            });
            throw new ServiceError(
              'DEVICE_ENROLLMENT_REVOKED',
              'O token de enrollment foi revogado.',
              409
            );
          }

          if (enrollment.consumedAt !== null) {
            const consumedCredential = enrollment.consumedCredentialId
              ? await lockDeviceCredential(transaction, enrollment.consumedCredentialId)
              : null;

            if (!consumedCredential || consumedCredential.deviceId !== device.id) {
              throw new ServiceError(
                'DEVICE_ENROLLMENT_CONFLICT',
                'Inconsistência na credencial vinculada ao enrollment.',
                409
              );
            }

            if (!constantTimeHashEquals(secretHash, consumedCredential.secretHash)) {
              logger.warn('device_enrollment_denied', {
                reasonCode: 'ENROLLMENT_SECRET_CONFLICT',
                deviceId: device.id,
                enrollmentId: enrollment.id,
                requestId: data.requestId
              });
              throw new ServiceError(
                'DEVICE_ENROLLMENT_CONFLICT',
                'O token de enrollment já foi consumido com outro segredo.',
                409
              );
            }

            if (consumedCredential.revokedAt !== null) {
              logger.warn('device_enrollment_denied', {
                reasonCode: 'CONSUMED_CREDENTIAL_REVOKED',
                deviceId: device.id,
                enrollmentId: enrollment.id,
                credentialId: consumedCredential.id,
                requestId: data.requestId
              });
              throw new ServiceError(
                'DEVICE_CREDENTIAL_REVOKED',
                'A credencial gerada por este enrollment foi revogada.',
                409
              );
            }

            if (device.status === DeviceStatus.DISABLED) {
              logger.warn('device_enrollment_denied', {
                reasonCode: 'DEVICE_DISABLED',
                deviceId: device.id,
                enrollmentId: enrollment.id,
                requestId: data.requestId
              });
              throw new ServiceError(
                'DEVICE_DISABLED',
                'O dispositivo está desativado.',
                403
              );
            }

            return {
              enrollmentId: enrollment.id,
              deviceId: device.id,
              credentialId: consumedCredential.id,
              idempotent: true
            };
          }

          if (enrollment.expiresAt <= dbNow) {
            logger.warn('device_enrollment_denied', {
              reasonCode: 'ENROLLMENT_EXPIRED',
              deviceId: device.id,
              enrollmentId: enrollment.id,
              requestId: data.requestId
            });
            throw new ServiceError(
              'DEVICE_ENROLLMENT_EXPIRED',
              'O token de enrollment expirou.',
              410
            );
          }

          if (device.status !== DeviceStatus.PROVISIONING) {
            logger.warn('device_enrollment_denied', {
              reasonCode: 'DEVICE_NOT_IN_PROVISIONING',
              deviceId: device.id,
              deviceStatus: device.status,
              enrollmentId: enrollment.id,
              requestId: data.requestId
            });
            throw new ServiceError(
              'DEVICE_ENROLLMENT_NOT_ALLOWED',
              'O dispositivo não está em PROVISIONING para concluir o enrollment.',
              409
            );
          }

          let credential;
          try {
            credential = await transaction.deviceCredential.create({
              data: {
                deviceId: device.id,
                secretHash
              }
            });
          } catch (error) {
            if (error?.code === 'P2002') {
              throw new ServiceError(
                'DEVICE_CREDENTIAL_SECRET_CONFLICT',
                'O segredo informado não pode ser reutilizado.',
                409
              );
            }
            throw error;
          }

          await transaction.deviceEnrollment.update({
            where: { id: enrollment.id },
            data: {
              consumedAt: dbNow,
              consumedCredentialId: credential.id
            }
          });

          await auditService.record(
            {
              actorType: SecurityActorType.DEVICE,
              actorId: device.id,
              action: 'DEVICE_ENROLLMENT_CONSUMED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'DeviceCredential',
              resourceId: credential.id,
              requestId: data.requestId,
              metadata: {
                enrollmentId: enrollment.id,
                deviceId: device.id
              }
            },
            { transaction }
          );

          return {
            enrollmentId: enrollment.id,
            deviceId: device.id,
            credentialId: credential.id,
            idempotent: false
          };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async revokeEnrollment(input) {
      const data = revokeEnrollmentSchema.parse(input);
      const lookup = await prisma.deviceEnrollment.findUnique({
        where: { id: data.enrollmentId },
        select: { id: true, deviceId: true }
      });

      if (!lookup) {
        throw new ServiceError('DEVICE_ENROLLMENT_NOT_FOUND', 'Enrollment não encontrado.', 404);
      }

      return prisma.$transaction(
        async (transaction) => {
          const { device, storeId, dbNow } = await serviceAuthService.authorizeDeviceAccess(
            {
              serviceClientId: data.serviceClientId,
              serviceCredentialId: data.serviceCredentialId,
              deviceId: lookup.deviceId,
              expectedStoreId: data.expectedStoreId,
              requiredScopes: [SGM_SCOPES.DEVICES_PROVISION],
              lockDeviceMode: 'SHARE',
              requestId: data.requestId
            },
            { transaction }
          );

          const enrollment = await lockDeviceEnrollment(transaction, lookup.id);
          if (!enrollment) {
            throw new ServiceError('DEVICE_ENROLLMENT_NOT_FOUND', 'Enrollment não encontrado.', 404);
          }

          if (enrollment.consumedAt !== null) {
            throw new ServiceError(
              'DEVICE_ENROLLMENT_ALREADY_CONSUMED',
              'Não é possível revogar um enrollment já consumido.',
              409
            );
          }

          if (enrollment.revokedAt !== null) {
            return {
              enrollmentId: enrollment.id,
              deviceId: device.id,
              revokedAt: enrollment.revokedAt,
              revoked: false
            };
          }

          const updated = await transaction.deviceEnrollment.update({
            where: { id: enrollment.id },
            data: { revokedAt: dbNow }
          });

          await auditService.record(
            {
              actorType: SecurityActorType.SERVICE_CLIENT,
              actorId: data.serviceClientId,
              action: 'DEVICE_ENROLLMENT_REVOKED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'DeviceEnrollment',
              resourceId: enrollment.id,
              reasonCode: data.reasonCode ?? null,
              requestId: data.requestId,
              metadata: {
                deviceId: device.id,
                storeId
              }
            },
            { transaction }
          );

          return {
            enrollmentId: updated.id,
            deviceId: device.id,
            revokedAt: updated.revokedAt,
            revoked: true
          };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    }
  });
}
