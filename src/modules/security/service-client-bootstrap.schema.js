import { z } from 'zod';
import { nonEmptySgmScopesSchema, SGM_SCOPE_VALUES } from './scopes.js';

const uuidSchema = z.uuid();

export const externalStoreSpecSchema = z
  .object({
    externalId: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(255).optional()
  })
  .strict();

export const bootstrapServiceClientSchema = z
  .object({
    clientId: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(255),
    scopes: nonEmptySgmScopesSchema.default([...SGM_SCOPE_VALUES]),
    storeIds: z.array(uuidSchema).default([]),
    externalStores: z.array(externalStoreSpecSchema).default([]),
    storeScopes: nonEmptySgmScopesSchema.optional(),
    issueCredential: z.boolean().optional(),
    actorId: z.string().trim().min(1).max(128).default('bootstrap-cli'),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();
