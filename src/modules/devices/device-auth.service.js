import { DeviceStatus } from '../../generated/prisma/enums.ts';
import { ServiceError } from '../../shared/errors/service-error.js';
import { constantTimeHashEquals, hashSecret } from '../../shared/utils/crypto.js';
import { securityLogger } from '../../shared/utils/security-logger.js';
import { LAST_USED_TOUCH_INTERVAL_MS } from '../security/service-auth.service.js';
import { authenticateDeviceSchema } from './device-auth.schema.js';

export function createDeviceAuthService(
  prisma,
  {
    logger = securityLogger,
    now = () => new Date(),
    lastUsedTouchIntervalMs = LAST_USED_TOUCH_INTERVAL_MS
  } = {}
) {
  if (!prisma?.deviceCredential || !prisma?.device) {
    throw new TypeError('A Prisma Client instance deve ser fornecida.');
  }

  return Object.freeze({
    async authenticate(input) {
      const { deviceSecret, requestId } = authenticateDeviceSchema.parse(input);
      const secretHash = hashSecret(deviceSecret);
      const currentNow = now();

      const credential = await prisma.deviceCredential.findUnique({
        where: { secretHash },
        include: { device: true }
      });

      if (!credential || !constantTimeHashEquals(credential.secretHash, secretHash)) {
        logger.warn('device_auth_denied', {
          reasonCode: 'INVALID_CREDENTIAL',
          requestId
        });
        throw new ServiceError('DEVICE_AUTH_INVALID', 'Credencial do dispositivo inválida.', 401);
      }

      if (credential.revokedAt !== null) {
        logger.warn('device_auth_denied', {
          reasonCode: 'CREDENTIAL_REVOKED',
          deviceId: credential.deviceId,
          credentialId: credential.id,
          requestId
        });
        throw new ServiceError('DEVICE_AUTH_INVALID', 'Credencial do dispositivo revogada.', 401);
      }

      if (credential.expiresAt !== null && credential.expiresAt <= currentNow) {
        logger.warn('device_auth_denied', {
          reasonCode: 'CREDENTIAL_EXPIRED',
          deviceId: credential.deviceId,
          credentialId: credential.id,
          requestId
        });
        throw new ServiceError('DEVICE_AUTH_INVALID', 'Credencial do dispositivo expirada.', 401);
      }

      if (credential.device.status !== DeviceStatus.ACTIVE) {
        logger.warn('device_auth_denied', {
          reasonCode: 'DEVICE_NOT_ACTIVE',
          deviceId: credential.deviceId,
          deviceStatus: credential.device.status,
          credentialId: credential.id,
          requestId
        });
        throw new ServiceError(
          'DEVICE_NOT_ACTIVE',
          'O dispositivo não está ativo para operações.',
          403
        );
      }

      const touchThreshold = new Date(currentNow.getTime() - lastUsedTouchIntervalMs);
      if (credential.lastUsedAt === null || credential.lastUsedAt <= touchThreshold) {
        await prisma.deviceCredential.updateMany({
          where: {
            id: credential.id,
            OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: touchThreshold } }]
          },
          data: { lastUsedAt: currentNow }
        });
      }

      return {
        device: {
          id: credential.device.id,
          deviceUid: credential.device.deviceUid,
          name: credential.device.name,
          function: credential.device.function,
          status: credential.device.status,
          firmwareVersion: credential.device.firmwareVersion,
          sectorId: credential.device.sectorId,
          lastSeenAt: credential.device.lastSeenAt
        },
        credential: {
          id: credential.id,
          deviceId: credential.deviceId,
          createdAt: credential.createdAt,
          expiresAt: credential.expiresAt
        }
      };
    }
  });
}
