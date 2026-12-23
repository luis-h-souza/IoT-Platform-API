import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnv } from '../../src/config/env.js';

test('uses defaults when environment variables are not provided', () => {
  assert.deepEqual(parseEnv({}), {
    NODE_ENV: 'development',
    PORT: 3000,
    LOG_LEVEL: 'info',
    DEVICE_ENROLLMENT_TTL_HOURS: 24
  });
});

test('accepts valid settings and converts a string PORT to a number', () => {
  const testDatabaseUrl =
    'postgresql://iot_test:iot_test_local_only@127.0.0.1:54329/iot_platform_test?schema=public';

  assert.deepEqual(
    parseEnv({
      NODE_ENV: 'test',
      PORT: '3000',
      LOG_LEVEL: 'debug',
      DEVICE_ENROLLMENT_TTL_HOURS: '48',
      TEST_DATABASE_URL: testDatabaseUrl
    }),
    {
      NODE_ENV: 'test',
      PORT: 3000,
      LOG_LEVEL: 'debug',
      DEVICE_ENROLLMENT_TTL_HOURS: 48,
      TEST_DATABASE_URL: testDatabaseUrl
    }
  );
});

test('requires TEST_DATABASE_URL in the test environment', () => {
  assert.throws(() => parseEnv({ NODE_ENV: 'test' }), /TEST_DATABASE_URL/);
});

test('accepts PORT when it is already a number', () => {
  assert.equal(parseEnv({ PORT: 3000 }).PORT, 3000);
});

test('accepts pooled and direct Neon PostgreSQL URLs in their respective variables', () => {
  const pooledUrl = 'postgresql://test:test@ep-test-pooler.us-east-2.aws.neon.tech/neondb';
  const directUrl = 'postgresql://test:test@ep-test.us-east-2.aws.neon.tech/neondb';

  assert.deepEqual(parseEnv({ DATABASE_URL: pooledUrl, DIRECT_URL: directUrl }), {
    NODE_ENV: 'development',
    PORT: 3000,
    LOG_LEVEL: 'info',
    DEVICE_ENROLLMENT_TTL_HOURS: 24,
    DATABASE_URL: pooledUrl,
    DIRECT_URL: directUrl
  });
});

test('rejects invalid database URLs without echoing their contents', () => {
  const invalidUrl = 'not-a-url-containing-a-secret';

  assert.throws(() => parseEnv({ DATABASE_URL: invalidUrl }), (error) => {
    assert.match(error.message, /DATABASE_URL/);
    assert.equal(error.message.includes(invalidUrl), false);
    return true;
  });
});

test('rejects a direct URL that uses the Neon pooler hostname', () => {
  const pooledUrl = 'postgresql://test:test@ep-test-pooler.us-east-2.aws.neon.tech/neondb';

  assert.throws(() => parseEnv({ DIRECT_URL: pooledUrl }), /DIRECT_URL/);
});

test('rejects an empty PORT without silently applying the default', () => {
  assert.throws(() => parseEnv({ PORT: '' }), (error) => {
    assert.match(error.message, /PORT/);
    assert.match(error.message, /não pode estar vazio/);
    return true;
  });
});

test('rejects invalid PORT values without including them in the error', () => {
  for (const value of ['abc-secret-value', '0', '65536', '3000.5']) {
    assert.throws(() => parseEnv({ PORT: value }), (error) => {
      assert.match(error.message, /PORT/);
      assert.equal(error.message.includes(value), false);
      return true;
    });
  }
});

test('rejects an invalid NODE_ENV without including its value in the error', () => {
  const invalidValue = 'private-node-env-value';

  assert.throws(() => parseEnv({ NODE_ENV: invalidValue }), (error) => {
    assert.match(error.message, /NODE_ENV/);
    assert.equal(error.message.includes(invalidValue), false);
    return true;
  });
});

test('rejects an invalid LOG_LEVEL without including its value in the error', () => {
  const invalidValue = 'private-log-level-value';

  assert.throws(() => parseEnv({ LOG_LEVEL: invalidValue }), (error) => {
    assert.match(error.message, /LOG_LEVEL/);
    assert.equal(error.message.includes(invalidValue), false);
    return true;
  });
});

test('rejects non-decimal PORT representations', () => {
  for (const value of ['3e3', '0xBB8', '+3000', '30 00']) {
    assert.throws(() => parseEnv({ PORT: value }));
  }
});

test('validates DEVICE_ENROLLMENT_TTL_HOURS bounds and rejects invalid values without echoing them', () => {
  assert.equal(parseEnv({ DEVICE_ENROLLMENT_TTL_HOURS: 12 }).DEVICE_ENROLLMENT_TTL_HOURS, 12);

  for (const value of ['', '0']) {
    assert.throws(() => parseEnv({ DEVICE_ENROLLMENT_TTL_HOURS: value }), /DEVICE_ENROLLMENT_TTL_HOURS/);
  }

  for (const value of ['721', '24.5', 'secret-invalid-ttl']) {
    assert.throws(() => parseEnv({ DEVICE_ENROLLMENT_TTL_HOURS: value }), (error) => {
      assert.match(error.message, /DEVICE_ENROLLMENT_TTL_HOURS/);
      assert.equal(error.message.includes(value), false);
      return true;
    });
  }
});

test('validates Upstash Redis REST pairing and HTTPS requirement in production without echoing secrets', () => {
  const secretToken = 'upstash-secret-token-value';

  assert.throws(() => parseEnv({ UPSTASH_REDIS_REST_URL: 'https://example.upstash.io' }), /UPSTASH_REDIS_REST_TOKEN/);
  assert.throws(
    () => parseEnv({ UPSTASH_REDIS_REST_TOKEN: secretToken }),
    (error) => {
      assert.match(error.message, /UPSTASH_REDIS_REST_URL/);
      assert.equal(error.message.includes(secretToken), false);
      return true;
    }
  );

  assert.throws(
    () =>
      parseEnv({
        NODE_ENV: 'production',
        UPSTASH_REDIS_REST_URL: 'http://insecure.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: secretToken
      }),
    /UPSTASH_REDIS_REST_URL/
  );

  const valid = parseEnv({
    NODE_ENV: 'production',
    UPSTASH_REDIS_REST_URL: 'https://valid.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: secretToken
  });
  assert.equal(valid.UPSTASH_REDIS_REST_URL, 'https://valid.upstash.io');
  assert.equal(valid.UPSTASH_REDIS_REST_TOKEN, secretToken);
});
