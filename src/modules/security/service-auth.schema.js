import { z } from 'zod';
import { SecurityActorType } from '../../generated/prisma/enums.ts';
import { sgmScopeSchema, sgmScopesArraySchema } from './scopes.js';

export const serviceUuidSchema = z.uuid();

export const authenticateServiceSchema = z
  .object({
    clientId: z.string().trim().min(1).max(128),
    clientSecret: z.string().trim().min(32).max(512),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const authorizeStoreAccessSchema = z
  .object({
    serviceClientId: serviceUuidSchema,
    serviceCredentialId: serviceUuidSchema.optional(),
    storeId: serviceUuidSchema,
    requiredScopes: z.array(sgmScopeSchema).min(1),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const authorizeDeviceAccessSchema = z
  .object({
    serviceClientId: serviceUuidSchema,
    serviceCredentialId: serviceUuidSchema.optional(),
    deviceId: serviceUuidSchema,
    expectedStoreId: serviceUuidSchema.optional(),
    requiredScopes: z.array(sgmScopeSchema).min(1),
    lockDeviceMode: z.enum(['SHARE', 'UPDATE']).default('SHARE'),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const rotateServiceCredentialSchema = z
  .object({
    serviceClientId: serviceUuidSchema,
    overlapHours: z.number().int().min(1).max(24).default(24),
    actorType: z.enum(SecurityActorType).default(SecurityActorType.SYSTEM),
    actorId: z.string().trim().min(1).max(128).default('system'),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const revokeServiceCredentialSchema = z
  .object({
    serviceClientId: serviceUuidSchema,
    credentialId: serviceUuidSchema,
    reasonCode: z.string().trim().min(1).max(128).optional(),
    actorType: z.enum(SecurityActorType).default(SecurityActorType.SYSTEM),
    actorId: z.string().trim().min(1).max(128).default('system'),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const upsertServiceStoreGrantSchema = z
  .object({
    serviceClientId: serviceUuidSchema,
    storeId: serviceUuidSchema,
    scopes: sgmScopesArraySchema,
    actorType: z.enum(SecurityActorType).default(SecurityActorType.SYSTEM),
    actorId: z.string().trim().min(1).max(128).default('system'),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const revokeServiceStoreGrantSchema = z
  .object({
    serviceClientId: serviceUuidSchema,
    storeId: serviceUuidSchema,
    reasonCode: z.string().trim().min(1).max(128).optional(),
    actorType: z.enum(SecurityActorType).default(SecurityActorType.SYSTEM),
    actorId: z.string().trim().min(1).max(128).default('system'),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const listAuthorizedStoresSchema = z
  .object({
    serviceClientId: serviceUuidSchema,
    serviceCredentialId: serviceUuidSchema.optional(),
    requiredScopes: z.array(sgmScopeSchema).min(1),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();
