import { z } from 'zod';

export const authenticateDeviceSchema = z
  .object({
    deviceSecret: z.string().trim().min(32).max(512),
    requestId: z.string().trim().min(1).max(128).optional()
  })
  .strict();
