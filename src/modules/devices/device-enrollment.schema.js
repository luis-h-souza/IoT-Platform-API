import { z } from 'zod';

export const enrollmentUuidSchema = z.uuid();

export const issueEnrollmentSchema = z
  .object({
    deviceId: enrollmentUuidSchema,
    serviceClientId: enrollmentUuidSchema,
    serviceCredentialId: enrollmentUuidSchema.optional(),
    expectedStoreId: enrollmentUuidSchema.optional(),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const consumeEnrollmentSchema = z
  .object({
    enrollmentToken: z.string().trim().min(32).max(512),
    deviceSecret: z.string().trim().min(32).max(512),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const revokeEnrollmentSchema = z
  .object({
    enrollmentId: enrollmentUuidSchema,
    serviceClientId: enrollmentUuidSchema,
    serviceCredentialId: enrollmentUuidSchema.optional(),
    expectedStoreId: enrollmentUuidSchema.optional(),
    reasonCode: z.string().trim().min(1).max(128).optional(),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();
