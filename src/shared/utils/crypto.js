import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const MIN_SECRET_ENTROPY_BYTES = 32;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Gera um segredo ou token opaco com entropia criptográfica mínima de 32 bytes.
 */
export function generateOpaqueSecret(byteLength = MIN_SECRET_ENTROPY_BYTES) {
  if (!Number.isInteger(byteLength) || byteLength < MIN_SECRET_ENTROPY_BYTES) {
    throw new RangeError(`A entropia mínima exigida é de ${MIN_SECRET_ENTROPY_BYTES} bytes.`);
  }

  return randomBytes(byteLength).toString('base64url');
}

/**
 * Calcula o hash SHA-256 em hexadecimal para armazenamento seguro de credenciais e tokens.
 */
export function hashSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new TypeError('O segredo deve ser uma string não vazia.');
  }

  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * Compara dois hashes SHA-256 em tempo constante.
 */
export function constantTimeHashEquals(leftHash, rightHash) {
  if (
    typeof leftHash !== 'string' ||
    typeof rightHash !== 'string' ||
    !SHA256_HEX_PATTERN.test(leftHash) ||
    !SHA256_HEX_PATTERN.test(rightHash)
  ) {
    return false;
  }

  const left = Buffer.from(leftHash.toLowerCase(), 'hex');
  const right = Buffer.from(rightHash.toLowerCase(), 'hex');

  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Compara um segredo recebido em texto com um hash SHA-256 armazenado em tempo constante.
 */
export function verifySecretHash(secret, expectedHash) {
  if (typeof secret !== 'string' || secret.length === 0) {
    return false;
  }

  return constantTimeHashEquals(hashSecret(secret), expectedHash);
}
