import { z } from 'zod';
import { SecurityActorType, SecurityAuditOutcome } from '../../generated/prisma/enums.ts';

export const recordSecurityAuditEventSchema = z
  .object({
    actorType: z.enum(SecurityActorType),
    actorId: z.string().trim().min(1).max(128),
    action: z.string().trim().min(1).max(128),
    outcome: z.enum(SecurityAuditOutcome),
    resourceType: z.string().trim().min(1).max(64).nullable().optional(),
    resourceId: z.string().trim().min(1).max(128).nullable().optional(),
    reasonCode: z.string().trim().min(1).max(128).nullable().optional(),
    requestId: z.string().trim().min(1).max(128).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional()
  })
  .strict();
