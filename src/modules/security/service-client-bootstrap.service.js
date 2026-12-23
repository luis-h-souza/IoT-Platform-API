import {
  SecurityActorType,
  SecurityAuditOutcome,
  ServiceClientStatus
} from '../../generated/prisma/enums.ts';
import { ServiceError } from '../../shared/errors/service-error.js';
import { generateOpaqueSecret, hashSecret } from '../../shared/utils/crypto.js';
import { createSecurityAuditService } from './audit.service.js';
import { lockServiceClient, lockServiceStoreGrant } from './lock-helpers.js';
import { bootstrapServiceClientSchema } from './service-client-bootstrap.schema.js';

export function createServiceClientBootstrapService(
  prisma,
  { auditService = createSecurityAuditService(prisma) } = {}
) {
  if (!prisma?.serviceClient || !prisma?.serviceCredential || !prisma?.serviceStoreGrant || !prisma?.store) {
    throw new TypeError('A Prisma Client instance deve ser fornecida.');
  }

  return Object.freeze({
    async bootstrap(input) {
      const data = bootstrapServiceClientSchema.parse(input);
      const effectiveGrantScopes = data.storeScopes ?? data.scopes;

      return prisma.$transaction(
        async (transaction) => {
          const existingLookup = await transaction.serviceClient.findUnique({
            where: { clientId: data.clientId },
            select: { id: true }
          });

          let client;
          let created = false;

          if (existingLookup) {
            const lockedClient = await lockServiceClient(transaction, existingLookup.id, 'UPDATE');
            if (!lockedClient) {
              throw new ServiceError('SERVICE_CLIENT_NOT_FOUND', 'Cliente de serviço não encontrado.', 404);
            }

            if (lockedClient.status !== ServiceClientStatus.ACTIVE) {
              throw new ServiceError(
                'SERVICE_CLIENT_DISABLED',
                'Não é possível provisionar um cliente de serviço desativado.',
                409
              );
            }

            client = await transaction.serviceClient.update({
              where: { id: lockedClient.id },
              data: {
                name: data.name,
                scopes: data.scopes
              }
            });
          } else {
            client = await transaction.serviceClient.create({
              data: {
                clientId: data.clientId,
                name: data.name,
                status: ServiceClientStatus.ACTIVE,
                scopes: data.scopes
              }
            });
            created = true;
          }

          const shouldIssueCredential = data.issueCredential ?? created;
          let issuedCredential = null;

          if (shouldIssueCredential) {
            const clientSecret = generateOpaqueSecret(32);
            const secretHash = hashSecret(clientSecret);
            const credential = await transaction.serviceCredential.create({
              data: {
                serviceClientId: client.id,
                secretHash
              }
            });

            issuedCredential = {
              credentialId: credential.id,
              clientSecret,
              createdAt: credential.createdAt
            };
          }

          const storesById = new Map();

          for (const storeId of new Set(data.storeIds)) {
            const store = await transaction.store.findUnique({ where: { id: storeId } });
            if (!store) {
              throw new ServiceError('STORE_NOT_FOUND', 'Loja não encontrada.', 404);
            }
            storesById.set(store.id, store);
          }

          for (const externalSpec of data.externalStores) {
            let store = await transaction.store.findUnique({
              where: { externalId: externalSpec.externalId }
            });

            if (!store) {
              if (!externalSpec.name) {
                throw new ServiceError(
                  'STORE_NOT_FOUND',
                  `Loja com externalId "${externalSpec.externalId}" não encontrada e sem nome para criação.`,
                  404
                );
              }

              store = await transaction.store.create({
                data: {
                  externalId: externalSpec.externalId,
                  name: externalSpec.name
                }
              });
            }

            storesById.set(store.id, store);
          }

          const grantedStores = [];
          const sortedStoreIds = [...storesById.keys()].sort();

          for (const storeId of sortedStoreIds) {
            const store = storesById.get(storeId);
            await lockServiceStoreGrant(transaction, client.id, storeId, 'UPDATE');

            await transaction.serviceStoreGrant.upsert({
              where: {
                serviceClientId_storeId: {
                  serviceClientId: client.id,
                  storeId
                }
              },
              create: {
                serviceClientId: client.id,
                storeId,
                scopes: effectiveGrantScopes
              },
              update: {
                scopes: effectiveGrantScopes
              }
            });

            grantedStores.push({
              id: store.id,
              name: store.name,
              externalId: store.externalId,
              scopes: [...effectiveGrantScopes]
            });
          }

          await auditService.record(
            {
              actorType: SecurityActorType.SYSTEM,
              actorId: data.actorId,
              action: 'SERVICE_CLIENT_BOOTSTRAPPED',
              outcome: SecurityAuditOutcome.SUCCESS,
              resourceType: 'ServiceClient',
              resourceId: client.id,
              requestId: data.requestId,
              metadata: {
                clientId: client.clientId,
                created,
                credentialIssued: Boolean(issuedCredential),
                credentialId: issuedCredential?.credentialId ?? null,
                scopes: data.scopes,
                grantedStoreIds: sortedStoreIds
              }
            },
            { transaction }
          );

          return {
            created,
            serviceClient: {
              id: client.id,
              clientId: client.clientId,
              name: client.name,
              status: client.status,
              scopes: [...client.scopes]
            },
            stores: grantedStores,
            credential: issuedCredential
          };
        },
        { isolationLevel: 'ReadCommitted' }
      );
    }
  });
}
