import { env } from '../../config/env.js';

const LOG_PRIORITY = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
  debug: 3
});

const SENSITIVE_KEY_PATTERN =
  /^(secret|clientsecret|devicesecret|token|enrollmenttoken|authorization|cookie|password|passwd|pwd|secrethash|tokenhash|databaseurl|directurl|testdatabaseurl)$/i;

function sanitizeString(value) {
  return value
    .replace(/postgres(?:ql)?:\/\/[^\s"'`<>]+/gi, '[URL_REMOVIDA]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REMOVIDO]')
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REMOVIDO]');
}

function sanitizeValue(value, depth = 0) {
  if (depth > 4) {
    return '[TRUNCADO]';
  }

  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return sanitizeString(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const sanitized = {};

    for (const [key, entryValue] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key.replace(/[_-]/g, ''))) {
        sanitized[key] = '[REMOVIDO]';
      } else {
        sanitized[key] = sanitizeValue(entryValue, depth + 1);
      }
    }

    return sanitized;
  }

  return String(value);
}

/**
 * Cria um logger JSON estruturado para eventos de segurança sem expor credenciais.
 */
export function createSecurityLogger({
  level = env.LOG_LEVEL,
  write = (line) => process.stdout.write(`${line}\n`),
  now = () => new Date()
} = {}) {
  const configuredPriority = LOG_PRIORITY[level] ?? LOG_PRIORITY.info;

  function log(entryLevel, event, metadata = {}) {
    const entryPriority = LOG_PRIORITY[entryLevel] ?? LOG_PRIORITY.info;
    if (entryPriority > configuredPriority) {
      return false;
    }

    const sanitizedMetadata = sanitizeValue(metadata);
    const payload = {
      timestamp: now().toISOString(),
      level: entryLevel,
      event: sanitizeString(String(event)),
      ...(sanitizedMetadata && typeof sanitizedMetadata === 'object' ? sanitizedMetadata : {})
    };

    write(JSON.stringify(payload));
    return true;
  }

  return Object.freeze({
    error: (event, metadata) => log('error', event, metadata),
    warn: (event, metadata) => log('warn', event, metadata),
    info: (event, metadata) => log('info', event, metadata),
    debug: (event, metadata) => log('debug', event, metadata)
  });
}

export const securityLogger = createSecurityLogger();
