
import 'dotenv/config';
import { z } from 'zod';

function integerEnvSchema({ min, max, defaultValue }) {
  return z.preprocess(
    (value) => {
      if (typeof value !== 'string') return value;

      const normalizedValue = value.trim();

      if (normalizedValue === '') return value;
      if (!/^\d+$/.test(normalizedValue)) return Number.NaN;

      return Number(normalizedValue);
    },
    z.number().int().min(min).max(max).default(defaultValue)
  );
}

const portSchema = integerEnvSchema({ min: 1, max: 65535, defaultValue: 3000 });
const enrollmentTtlHoursSchema = integerEnvSchema({ min: 1, max: 720, defaultValue: 24 });

function isNeonPostgresUrl(value) {
  try {
    const url = new URL(value);

    return (
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      url.hostname.endsWith('.neon.tech')
    );
  } catch {
    return false;
  }
}

function hasPoolerHostname(value, expectedPooled) {
  try {
    const endpointName = new URL(value).hostname.split('.')[0];
    return endpointName.endsWith('-pooler') === expectedPooled;
  } catch {
    return false;
  }
}

function optionalNeonUrl(expectedPooled) {
  return z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string()
      .url()
      .refine(isNeonPostgresUrl)
      .refine((value) => hasPoolerHostname(value, expectedPooled))
      .optional()
  );
}

function isLocalTestDatabaseUrl(value) {
  try {
    const url = new URL(value);

    return (
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1'].includes(url.hostname) &&
      url.port === '54329' &&
      url.pathname === '/iot_platform_test' &&
      decodeURIComponent(url.username) === 'iot_test' &&
      url.searchParams.get('schema') === 'public'
    );
  } catch {
    return false;
  }
}

function isUpstashRestUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: portSchema,
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  DEVICE_ENROLLMENT_TTL_HOURS: enrollmentTtlHoursSchema,

  DATABASE_URL: optionalNeonUrl(true),
  DIRECT_URL: optionalNeonUrl(false),

  TEST_DATABASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string()
      .url()
      .refine(
        isLocalTestDatabaseUrl,
        'deve apontar exclusivamente para o PostgreSQL local de testes.'
      )
      .optional()
  ),

  UPSTASH_REDIS_REST_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().refine(isUpstashRestUrl).optional()
  ),

  UPSTASH_REDIS_REST_TOKEN: z.preprocess(
    (value) => (value === '' ? undefined : value?.trim()),
    z.string().min(1).optional()
  )
}).superRefine((data, ctx) => {
  if (data.NODE_ENV === 'test' && !data.TEST_DATABASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['TEST_DATABASE_URL'],
      message: 'é obrigatória em ambiente de testes.'
    });
  }

  if (data.UPSTASH_REDIS_REST_URL && !data.UPSTASH_REDIS_REST_TOKEN) {
    ctx.addIssue({
      code: 'custom',
      path: ['UPSTASH_REDIS_REST_TOKEN'],
      message: 'é obrigatório quando UPSTASH_REDIS_REST_URL está configurada.'
    });
  }

  if (!data.UPSTASH_REDIS_REST_URL && data.UPSTASH_REDIS_REST_TOKEN) {
    ctx.addIssue({
      code: 'custom',
      path: ['UPSTASH_REDIS_REST_URL'],
      message: 'é obrigatória quando UPSTASH_REDIS_REST_TOKEN está configurado.'
    });
  }

  if (
    data.NODE_ENV === 'production' &&
    data.UPSTASH_REDIS_REST_URL &&
    new URL(data.UPSTASH_REDIS_REST_URL).protocol !== 'https:'
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['UPSTASH_REDIS_REST_URL'],
      message: 'deve usar HTTPS em produção.'
    });
  }
});

const fieldProblems = {
  NODE_ENV: 'deve ser development, test ou production.',
  PORT: 'deve ser um inteiro entre 1 e 65535 e não pode estar vazio.',
  LOG_LEVEL: 'deve ser error, warn, info ou debug.',
  DEVICE_ENROLLMENT_TTL_HOURS: 'deve ser um inteiro entre 1 e 720 e não pode estar vazio.',
  DATABASE_URL: 'deve ser uma URL PostgreSQL da Neon com hostname pooled (-pooler).',
  DIRECT_URL: 'deve ser uma URL PostgreSQL da Neon sem o sufixo -pooler.',
  TEST_DATABASE_URL: 'deve apontar para o PostgreSQL local autorizado e só pode ser usada em test.',
  UPSTASH_REDIS_REST_URL: 'deve ser uma URL HTTP/HTTPS válida (HTTPS obrigatório em production) e exige UPSTASH_REDIS_REST_TOKEN.',
  UPSTASH_REDIS_REST_TOKEN: 'deve ser informado quando UPSTASH_REDIS_REST_URL estiver configurada.'
};

export function parseEnv(source = process.env) {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const invalidFields = [
      ...new Set(
        result.error.issues.map((issue) => {
          const field = String(issue.path[0] ?? 'environment');
          const problem = fieldProblems[field] ?? 'contém uma configuração inválida.';

          return `- ${field}: ${problem}`;
        })
      )
    ];

    throw new Error(
      `Configuração de ambiente inválida:\n${invalidFields.join('\n')}`
    );
  }

  return result.data;
}

export const env = parseEnv();
