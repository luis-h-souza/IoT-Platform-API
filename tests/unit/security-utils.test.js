import assert from 'node:assert/strict';
import test from 'node:test';
import { SecurityActorType, SecurityAuditOutcome } from '../../src/generated/prisma/enums.ts';
import { createSecurityAuditService } from '../../src/modules/security/audit.service.js';
import {
  hasAllScopes,
  intersectScopes,
  SGM_SCOPES,
  sgmScopeSchema
} from '../../src/modules/security/scopes.js';
import {
  constantTimeHashEquals,
  generateOpaqueSecret,
  hashSecret,
  verifySecretHash
} from '../../src/shared/utils/crypto.js';
import { createSecurityLogger } from '../../src/shared/utils/security-logger.js';

test('crypto helpers generate high-entropy secrets and verify SHA-256 hashes in constant time', () => {
  assert.throws(() => generateOpaqueSecret(16), RangeError);

  const secret = generateOpaqueSecret(32);
  const hash = hashSecret(secret);

  assert.equal(hash.length, 64);
  assert.equal(verifySecretHash(secret, hash), true);
  assert.equal(verifySecretHash(`${secret}x`, hash), false);
  assert.equal(constantTimeHashEquals(hash, hash.toUpperCase()), true);
  assert.equal(constantTimeHashEquals(hash, 'not-a-hex-hash'), false);
});

test('security logger redacts credentials, tokens, headers, and database URLs', () => {
  const lines = [];
  const logger = createSecurityLogger({
    level: 'warn',
    write: (line) => lines.push(JSON.parse(line)),
    now: () => new Date('2026-12-23T12:00:00.000Z')
  });

  const emittedDebug = logger.debug('ignored_debug', { clientSecret: 'super-secret' });
  const emittedWarn = logger.warn('auth_denied', {
    clientId: 'sgm-prod',
    clientSecret: 'super-secret-value',
    authorization: 'Bearer abc.def.ghi',
    nested: { enrollmentToken: 'tok-123', detail: 'postgresql://user:pass@host/db' }
  });

  assert.equal(emittedDebug, false);
  assert.equal(emittedWarn, true);
  assert.equal(lines.length, 1);

  const raw = JSON.stringify(lines[0]);
  assert.equal(raw.includes('super-secret-value'), false);
  assert.equal(raw.includes('abc.def.ghi'), false);
  assert.equal(raw.includes('tok-123'), false);
  assert.equal(raw.includes('user:pass'), false);
  assert.equal(lines[0].clientId, 'sgm-prod');
  assert.equal(lines[0].clientSecret, '[REMOVIDO]');
});

test('scopes helpers compute global ∩ store intersection and reject wildcards', () => {
  assert.throws(() => sgmScopeSchema.parse('*'), { name: 'ZodError' });

  const effective = intersectScopes(
    [SGM_SCOPES.DEVICES_READ, SGM_SCOPES.COMMANDS_CREATE],
    [SGM_SCOPES.DEVICES_READ, SGM_SCOPES.EVENTS_READ]
  );

  assert.deepEqual(effective, [SGM_SCOPES.DEVICES_READ]);
  assert.equal(hasAllScopes(effective, [SGM_SCOPES.DEVICES_READ]), true);
  assert.equal(hasAllScopes(effective, [SGM_SCOPES.COMMANDS_CREATE]), false);
});

test('audit service rejects forbidden secret fields and oversized metadata', async () => {
  let creates = 0;
  const auditService = createSecurityAuditService({
    securityAuditEvent: {
      async create({ data }) {
        creates += 1;
        return { id: '11111111-1111-4111-8111-111111111111', ...data };
      }
    }
  });

  await assert.rejects(
    auditService.record({
      actorType: SecurityActorType.SYSTEM,
      actorId: 'system',
      action: 'TEST',
      outcome: SecurityAuditOutcome.SUCCESS,
      metadata: { nested: { secretHash: 'abc' } }
    }),
    { code: 'AUDIT_METADATA_FORBIDDEN_FIELD', statusCode: 422 }
  );

  await assert.rejects(
    auditService.record({
      actorType: SecurityActorType.SYSTEM,
      actorId: 'system',
      action: 'TEST',
      outcome: SecurityAuditOutcome.SUCCESS,
      metadata: { blob: 'a'.repeat(9000) }
    }),
    { code: 'AUDIT_METADATA_TOO_LARGE', statusCode: 413 }
  );

  assert.equal(creates, 0);
});
