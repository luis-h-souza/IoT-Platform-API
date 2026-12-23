import { z } from 'zod';

export const lifecycleUuidSchema = z.uuid();

export const deviceLifecycleTransitionSchema = z
  .object({
    deviceId: lifecycleUuidSchema,
    serviceClientId: lifecycleUuidSchema,
    serviceCredentialId: lifecycleUuidSchema.optional(),
    expectedStoreId: lifecycleUuidSchema.optional(),
    reasonCode: z.string().trim().min(1).max(128).optional(),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const revokeDeviceCredentialSchema = z
  .object({
    deviceId: lifecycleUuidSchema,
    credentialId: lifecycleUuidSchema,
    serviceClientId: lifecycleUuidSchema,
    serviceCredentialId: lifecycleUuidSchema.optional(),
    expectedStoreId: lifecycleUuidSchema.optional(),
    reasonCode: z.string().trim().min(1).max(128).optional(),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();
