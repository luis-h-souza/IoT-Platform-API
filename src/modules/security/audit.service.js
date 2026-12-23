import { ServiceError } from '../../shared/errors/service-error.js';
import { recordSecurityAuditEventSchema } from './audit.schema.js';

export const AUDIT_METADATA_MAX_BYTES = 8 * 1024;

const FORBIDDEN_METADATA_KEY_PATTERN =
  /^(secret|clientsecret|devicesecret|token|enrollmenttoken|authorization|cookie|password|passwd|pwd|secrethash|tokenhash)$/i;

function findForbiddenMetadataKey(value, depth = 0) {
  if (depth > 6 || !value || typeof value !== 'object') {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenMetadataKey(item, depth + 1);
      if (found) return found;
    }
    return null;
  }

  for (const [key, entryValue] of Object.entries(value)) {
    if (FORBIDDEN_METADATA_KEY_PATTERN.test(key.replace(/[_-]/g, ''))) {
      return key;
    }
    const nested = findForbiddenMetadataKey(entryValue, depth + 1);
    if (nested) return nested;
  }

  return null;
}

function normalizeAuditMetadata(metadata) {
  if (metadata === undefined || metadata === null) {
    return null;
  }

  const forbiddenKey = findForbiddenMetadataKey(metadata);
  if (forbiddenKey) {
    throw new ServiceError(
      'AUDIT_METADATA_FORBIDDEN_FIELD',
      'Os metadados de auditoria não podem conter segredos, tokens ou hashes.',
      422
    );
  }

  let serialized;
  try {
    serialized = JSON.stringify(metadata);
  } catch {
    throw new ServiceError('AUDIT_METADATA_INVALID', 'Os metadados de auditoria devem ser JSON válido.', 422);
  }

  if (typeof serialized !== 'string') {
    throw new ServiceError('AUDIT_METADATA_INVALID', 'Os metadados de auditoria devem ser JSON válido.', 422);
  }

  if (Buffer.byteLength(serialized) > AUDIT_METADATA_MAX_BYTES) {
    throw new ServiceError('AUDIT_METADATA_TOO_LARGE', 'Os metadados de auditoria excedem o limite permitido.', 413);
  }

  return JSON.parse(serialized);
}

/**
 * Persiste um evento append-only em security_audit_events.
 * Operações críticas devem invocá-lo dentro da mesma transação (Fail-Closed).
 */
export function createSecurityAuditService(prisma) {
  if (!prisma?.securityAuditEvent) {
    throw new TypeError('A Prisma Client instance deve ser fornecida.');
  }

  return Object.freeze({
    async record(input, { transaction = prisma } = {}) {
      const data = recordSecurityAuditEventSchema.parse(input);
      const metadata = normalizeAuditMetadata(data.metadata);

      return transaction.securityAuditEvent.create({
        data: {
          actorType: data.actorType,
          actorId: data.actorId,
          action: data.action,
          outcome: data.outcome,
          resourceType: data.resourceType ?? null,
          resourceId: data.resourceId ?? null,
          reasonCode: data.reasonCode ?? null,
          requestId: data.requestId ?? null,
          metadata
        }
      });
    }
  });
}
