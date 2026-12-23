import {
  SecurityActorType,
  SecurityAuditOutcome,
  ServiceClientStatus
} from '../../generated/prisma/enums.ts';
import { ServiceError } from '../../shared/errors/service-error.js';
import {
  constantTimeHashEquals,
  generateOpaqueSecret,
  hashSecret
} from '../../shared/utils/crypto.js';
import { securityLogger } from '../../shared/utils/security-logger.js';
import { createSecurityAuditService } from './audit.service.js';
import {
  getDbNow,
  lockDeviceWithStore,
  lockServiceClient,
  lockServiceCredential,
  lockServiceStoreGrant
} from './lock-helpers.js';
import { hasAllScopes, intersectScopes } from './scopes.js';
import {
  authenticateServiceSchema,
  authorizeDeviceAccessSchema,
  authorizeStoreAccessSchema,
  listAuthorizedStoresSchema,
  revokeServiceCredentialSchema,
  revokeServiceStoreGrantSchema,
  rotateServiceCredentialSchema,
  upsertServiceStoreGrantSchema
} from './service-auth.schema.js';

export const LAST_USED_TOUCH_INTERVAL_MS = 5 * 60_000;

function isCredentialExpired(credential, currentNow) {
  return credential.expiresAt !== null && credential.expiresAt <= currentNow;
}

export function createServiceAuthService(
  prisma,
  {
    auditService = createSecurityAuditService(prisma),
    logger = securityLogger,
    now = () => new Date(),
    lastUsedTouchIntervalMs = LAST_USED_TOUCH_INTERVAL_MS
  } = {}
) {
  if (!prisma?.serviceClient || !prisma?.serviceCredential || !prisma?.serviceStoreGrant) {
    throw new TypeError('A Prisma Client instance deve ser fornecida.');
  }

  async function validateAuthorizationInTransaction(
    transaction,
    { serviceClientId, serviceCredentialId, storeId, requiredScopes, requestId }
  ) {
    const currentNow = await getDbNow(transaction);
    const client = await lockServiceClient(transaction, serviceClientId, 'SHARE');

    if (!client || client.status !== ServiceClientStatus.ACTIVE) {
      logger.warn('service_authorization_denied', {
        reasonCode: client ? 'SERVICE_CLIENT_DISABLED' : 'SERVICE_CLIENT_NOT_FOUND',
        serviceClientId,
        storeId,
        requestId
      });
      throw new ServiceError('SERVICE_SCOPE_DENIED', 'Cliente de serviço não autorizado.', 403);
    }

    if (serviceCredentialId) {
      const credential = await lockServiceCredential(transaction, serviceCredentialId, 'SHARE');
      if (
        !credential ||
        credential.serviceClientId !== client.id ||
        credential.revokedAt !== null ||
        isCredentialExpired(credential, currentNow)
      ) {
        logger.warn('service_authorization_denied', {
          reasonCode: 'SERVICE_CREDENTIAL_INVALID',
          serviceClientId,
          serviceCredentialId,
          storeId,
          requestId
        });
        throw new ServiceError('SERVICE_AUTH_INVALID', 'Credencial de serviço inválida ou revogada.', 401);
      }
    }

    const grant = await lockServiceStoreGrant(transaction, client.id, storeId, 'SHARE');
    if (!grant) {
      logger.warn('service_authorization_denied', {
        reasonCode: 'SERVICE_STORE_GRANT_MISSING',
        serviceClientId,
        storeId,
        requiredScopes,
        requestId
      });
      throw new ServiceError('SERVICE_SCOPE_DENIED', 'Cliente de serviço sem permissão para esta loja.', 403);
    }

    const effectiveScopes = intersectScopes(client.scopes, grant.scopes);
    if (!hasAllScopes(effectiveScopes, requiredScopes)) {
      logger.warn('service_authorization_denied', {
        reasonCode: 'SERVICE_INSUFFICIENT_SCOPES',
        serviceClientId,
        storeId,
        requiredScopes,
        requestId
      });
      throw new ServiceError('SERVICE_SCOPE_DENIED', 'Cliente de serviço não possui os escopos exigidos.', 403);
    }

    return { serviceClient: client, storeGrant: grant, effectiveScopes, dbNow: currentNow };
  }

  return Object.freeze({
    async authenticate(input) {
      const { clientId, clientSecret, requestId } = authenticateServiceSchema.parse(input);
      const secretHash = hashSecret(clientSecret);
      const currentNow = now();

      const credential = await prisma.serviceCredential.findUnique({
        where: { secretHash },
        include: { serviceClient: true }
      });

      if (
        !credential ||
        !constantTimeHashEquals(credential.secretHash, secretHash) ||
        credential.serviceClient.clientId !== clientId
      ) {
        logger.warn('service_auth_denied', {
          reasonCode: 'INVALID_CREDENTIALS',
          clientId,
          requestId
        });
        throw new ServiceError('SERVICE_AUTH_INVALID', 'Credenciais de serviço inválidas.', 401);
      }

      if (credential.revokedAt !== null) {
        logger.warn('service_auth_denied', {
          reasonCode: 'CREDENTIAL_REVOKED',
          clientId,
          credentialId: credential.id,
          requestId
        });
        throw new ServiceError('SERVICE_AUTH_INVALID', 'Credencial de serviço revogada.', 401);
      }

      if (isCredentialExpired(credential, currentNow)) {
        logger.warn('service_auth_denied', {
          reasonCode: 'CREDENTIAL_EXPIRED',
          clientId,
          credentialId: credential.id,
          requestId
        });
        throw new ServiceError('SERVICE_AUTH_INVALID', 'Credencial de serviço expirada.', 401);
      }

      if (credential.serviceClient.status !== ServiceClientStatus.ACTIVE) {
        logger.warn('service_auth_denied', {
          reasonCode: 'SERVICE_CLIENT_DISABLED',
          clientId,
          credentialId: credential.id,
          requestId
        });
        throw new ServiceError('SERVICE_CLIENT_DISABLED', 'Cliente de serviço desativado.', 403);
      }

      const touchThreshold = new Date(currentNow.getTime() - lastUsedTouchIntervalMs);
      if (credential.lastUsedAt === null || credential.lastUsedAt <= touchThreshold) {
        await prisma.serviceCredential.updateMany({
          where: {
            id: credential.id,
            OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: touchThreshold } }]
          },
          data: { lastUsedAt: currentNow }
        });
      }

      return {
        serviceClient: {
          id: credential.serviceClient.id,
          clientId: credential.serviceClient.clientId,
          name: credential.serviceClient.name,
          status: credential.serviceClient.status,
          scopes: [...credential.serviceClient.scopes]
        },
        credential: {
          id: credential.id,
          serviceClientId: credential.serviceClientId,
          createdAt: credential.createdAt,
          expiresAt: credential.expiresAt
        }
      };
    },

    async authorizeStoreAccess(input, { transaction } = {}) {
      const data = authorizeStoreAccessSchema.parse(input);

      if (transaction) {
        return validateAuthorizationInTransaction(transaction, data);
      }

      return prisma.$transaction(
        (tx) => validateAuthorizationInTransaction(tx, data),
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async authorizeDeviceAccess(input, { transaction } = {}) {
      const data = authorizeDeviceAccessSchema.parse(input);

      const execute = async (tx) => {
        const deviceMeta = await tx.device.findUnique({
          where: { id: data.deviceId },
          select: { id: true, sector: { select: { storeId: true } } }
        });

        if (!deviceMeta) {
          throw new ServiceError('DEVICE_NOT_FOUND', 'Dispositivo não encontrado.', 404);
        }

        const resolvedStoreId = deviceMeta.sector.storeId;
        if (data.expectedStoreId && data.expectedStoreId !== resolvedStoreId) {
          logger.warn('service_authorization_denied', {
            reasonCode: 'DEVICE_STORE_MISMATCH',
            serviceClientId: data.serviceClientId,
            deviceId: data.deviceId,
            expectedStoreId: data.expectedStoreId,
            resolvedStoreId,
            requestId: data.requestId
          });
          throw new ServiceError('SERVICE_SCOPE_DENIED', 'O dispositivo não pertence à loja informada.', 403);
        }

        const authResult = await validateAuthorizationInTransaction(tx, {
          serviceClientId: data.serviceClientId,
          serviceCredentialId: data.serviceCredentialId,
          storeId: resolvedStoreId,
          requiredScopes: data.requiredScopes,
          requestId: data.requestId
        });

        const lockedDevice = await lockDeviceWithStore(tx, data.deviceId, data.lockDeviceMode);
        if (!lockedDevice) {
          throw new ServiceError('DEVICE_NOT_FOUND', 'Dispositivo não encontrado.', 404);
        }

        if (lockedDevice.storeId !== resolvedStoreId) {
          logger.warn('service_authorization_denied', {
            reasonCode: 'DEVICE_STORE_CHANGED_CONCURRENTLY',
            serviceClientId: data.serviceClientId,
            deviceId: data.deviceId,
            requestId: data.requestId
          });
          throw new ServiceError('SERVICE_SCOPE_DENIED', 'A loja do dispositivo foi alterada concorrentemente.', 403);
        }

        return { ...authResult, device: lockedDevice, storeId: resolvedStoreId };
      };

      if (transaction) {
        return execute(transaction);
      }

      return prisma.$transaction(execute, { isolationLevel: 'ReadCommitted' });
    },

    async rotateCredential(input) {
      const data = rotateServiceCredentialSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const client = await lockServiceClient(transaction, data.serviceClientId, 'UPDATE');
          if (!client) {
            throw new ServiceError('SERVICE_CLIENT_NOT_FOUND', 'Cliente de serviço não encontrado.', 404);
          }

          if (client.status !== ServiceClientStatus.ACTIVE) {
            throw new ServiceError('SERVICE_CLIENT_DISABLED', 'Cliente de serviço desativado.', 409);
          }

          const dbNow = await getDbNow(transaction);
          const overlapUntil = new Date(dbNow.getTime() + data.overlapHours * 3600_000);

          await transaction.$executeRaw`
            UPDATE "service_credentials"
            SET "expiresAt" = ${overlapUntil}
            WHERE "serviceClientId" = ${client.id}::uuid
              AND "revokedAt" IS NULL
              AND ("expiresAt" IS NULL OR "expiresAt" > ${overlapUntil})
          `;

          const clientSecret = generateOpaqueSecret(32);
          const secretHash = hashSecret(clientSecret);
          const created = await transaction.serviceCredential.create({
            data: {
              serviceClientId: client.id,
              secretHash
            }
          });

          await auditService.record(
            {
              actorType: data.actorType,
              actorId: data.actorId,
              action: 'SERVICE_CREDENTIAL_ROTATED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'ServiceCredential',
              resourceId: created.id,
              requestId: data.requestId,
              metadata: {
                serviceClientId: client.id,
                overlapHours: data.overlapHours,
                overlapUntil: overlapUntil.toISOString()
              }
            },
            { transaction }
          );

          return {
            credentialId: created.id,
            serviceClientId: client.id,
            clientId: client.clientId,
            clientSecret,
            overlapUntil,
            createdAt: created.createdAt
          };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async revokeCredential(input) {
      const data = revokeServiceCredentialSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const client = await lockServiceClient(transaction, data.serviceClientId, 'UPDATE');
          if (!client) {
            throw new ServiceError('SERVICE_CLIENT_NOT_FOUND', 'Cliente de serviço não encontrado.', 404);
          }

          const credential = await lockServiceCredential(transaction, data.credentialId, 'UPDATE');
          if (!credential || credential.serviceClientId !== client.id) {
            throw new ServiceError('SERVICE_CREDENTIAL_NOT_FOUND', 'Credencial de serviço não encontrada.', 404);
          }

          if (credential.revokedAt !== null) {
            return {
              credentialId: credential.id,
              serviceClientId: client.id,
              revokedAt: credential.revokedAt,
              revoked: false
            };
          }

          const dbNow = await getDbNow(transaction);
          const updated = await transaction.serviceCredential.update({
            where: { id: credential.id },
            data: { revokedAt: dbNow }
          });

          await auditService.record(
            {
              actorType: data.actorType,
              actorId: data.actorId,
              action: 'SERVICE_CREDENTIAL_REVOKED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'ServiceCredential',
              resourceId: credential.id,
              reasonCode: data.reasonCode ?? null,
              requestId: data.requestId,
              metadata: { serviceClientId: client.id }
            },
            { transaction }
          );

          return {
            credentialId: updated.id,
            serviceClientId: client.id,
            revokedAt: updated.revokedAt,
            revoked: true
          };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async upsertStoreGrant(input) {
      const data = upsertServiceStoreGrantSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const client = await lockServiceClient(transaction, data.serviceClientId, 'UPDATE');
          if (!client) {
            throw new ServiceError('SERVICE_CLIENT_NOT_FOUND', 'Cliente de serviço não encontrado.', 404);
          }

          const store = await transaction.store.findUnique({
            where: { id: data.storeId },
            select: { id: true }
          });
          if (!store) {
            throw new ServiceError('STORE_NOT_FOUND', 'Loja não encontrada.', 404);
          }

          await lockServiceStoreGrant(transaction, client.id, store.id, 'UPDATE');

          const grant = await transaction.serviceStoreGrant.upsert({
            where: {
              serviceClientId_storeId: {
                serviceClientId: client.id,
                storeId: store.id
              }
            },
            create: {
              serviceClientId: client.id,
              storeId: store.id,
              scopes: data.scopes
            },
            update: {
              scopes: data.scopes
            }
          });

          await auditService.record(
            {
              actorType: data.actorType,
              actorId: data.actorId,
              action: 'SERVICE_STORE_GRANT_UPSERTED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'ServiceStoreGrant',
              resourceId: `${client.id}:${store.id}`,
              requestId: data.requestId,
              metadata: {
                serviceClientId: client.id,
                storeId: store.id,
                scopes: data.scopes
              }
            },
            { transaction }
          );

          return grant;
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async revokeStoreGrant(input) {
      const data = revokeServiceStoreGrantSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const client = await lockServiceClient(transaction, data.serviceClientId, 'UPDATE');
          if (!client) {
            throw new ServiceError('SERVICE_CLIENT_NOT_FOUND', 'Cliente de serviço não encontrado.', 404);
          }

          const existing = await lockServiceStoreGrant(transaction, client.id, data.storeId, 'UPDATE');
          if (!existing) {
            throw new ServiceError('SERVICE_STORE_GRANT_NOT_FOUND', 'Grant de loja não encontrado.', 404);
          }

          await transaction.serviceStoreGrant.delete({
            where: {
              serviceClientId_storeId: {
                serviceClientId: client.id,
                storeId: data.storeId
              }
            }
          });

          await auditService.record(
            {
              actorType: data.actorType,
              actorId: data.actorId,
              action: 'SERVICE_STORE_GRANT_REVOKED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'ServiceStoreGrant',
              resourceId: `${client.id}:${data.storeId}`,
              reasonCode: data.reasonCode ?? null,
              requestId: data.requestId,
              metadata: {
                serviceClientId: client.id,
                storeId: data.storeId
              }
            },
            { transaction }
          );

          return { serviceClientId: client.id, storeId: data.storeId, revoked: true };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    },

    async listAuthorizedStores(input) {
      const data = listAuthorizedStoresSchema.parse(input);

      return prisma.$transaction(
        async (transaction) => {
          const currentNow = await getDbNow(transaction);
          const client = await lockServiceClient(transaction, data.serviceClientId, 'SHARE');

          if (!client || client.status !== ServiceClientStatus.ACTIVE) {
            throw new ServiceError('SERVICE_SCOPE_DENIED', 'Cliente de serviço não autorizado.', 403);
          }

          if (data.serviceCredentialId) {
            const credential = await lockServiceCredential(transaction, data.serviceCredentialId, 'SHARE');
            if (
              !credential ||
              credential.serviceClientId !== client.id ||
              credential.revokedAt !== null ||
              isCredentialExpired(credential, currentNow)
            ) {
              throw new ServiceError('SERVICE_AUTH_INVALID', 'Credencial de serviço inválida ou revogada.', 401);
            }
          }

          const grants = await transaction.serviceStoreGrant.findMany({
            where: { serviceClientId: client.id },
            include: { store: true },
            orderBy: [{ store: { name: 'asc' } }, { storeId: 'asc' }]
          });

          return grants
            .map((grant) => ({
              store: grant.store,
              effectiveScopes: intersectScopes(client.scopes, grant.scopes)
            }))
            .filter(({ effectiveScopes }) => hasAllScopes(effectiveScopes, data.requiredScopes))
            .map(({ store }) => store);
        },
        { isolationLevel: 'ReadCommitted' }
      );
    }
  });
}
