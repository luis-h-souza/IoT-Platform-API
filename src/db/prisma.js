
import { PrismaNeon } from '@prisma/adapter-neon';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.ts';
import { env } from '../config/env.js';

let adapter;

if (env.NODE_ENV === 'test') {
  if (!env.TEST_DATABASE_URL) {
    throw new Error('TEST_DATABASE_URL não configurada.');
  }

  adapter = new PrismaPg({
    connectionString: env.TEST_DATABASE_URL
  });
} else {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL não configurada.');
  }

  adapter = new PrismaNeon({
    connectionString: env.DATABASE_URL
  });
}

// Aguarda mais tempo no cold-start do Neon para evitar P2028 no padrão de 2000ms.
export const DEFAULT_TRANSACTION_OPTIONS = Object.freeze({
  maxWait: 10_000,
  timeout: 15_000
});

export const prisma = new PrismaClient({
  adapter,
  transactionOptions: DEFAULT_TRANSACTION_OPTIONS
});
