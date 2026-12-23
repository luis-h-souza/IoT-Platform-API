import { z } from 'zod';

export const SGM_SCOPES = Object.freeze({
  STORES_READ: 'stores:read',
  SECTORS_READ: 'sectors:read',
  SECTORS_CREATE: 'sectors:create',
  DEVICES_READ: 'devices:read',
  DEVICES_CREATE: 'devices:create',
  DEVICES_PROVISION: 'devices:provision',
  DEVICES_ACTIVATE: 'devices:activate',
  DEVICES_DISABLE: 'devices:disable',
  COMMANDS_CREATE: 'commands:create',
  COMMANDS_READ: 'commands:read',
  EVENTS_READ: 'events:read',
  CREDENTIALS_REVOKE: 'credentials:revoke'
});

export const SGM_SCOPE_VALUES = Object.freeze(Object.values(SGM_SCOPES));

export const sgmScopeSchema = z.enum(SGM_SCOPE_VALUES);
export const sgmScopesArraySchema = z.array(sgmScopeSchema).transform((scopes) => [...new Set(scopes)]);
export const nonEmptySgmScopesSchema = z
  .array(sgmScopeSchema)
  .min(1)
  .transform((scopes) => [...new Set(scopes)]);

/**
 * Calcula os scopes efetivos de um cliente de serviço pela interseção entre
 * seus scopes globais e os scopes concedidos para uma loja específica.
 */
export function intersectScopes(globalScopes = [], storeScopes = []) {
  const storeScopeSet = new Set(storeScopes);
  return [...new Set(globalScopes)].filter((scope) => storeScopeSet.has(scope));
}

export function hasAllScopes(effectiveScopes, requiredScopes) {
  const effectiveSet = new Set(effectiveScopes);
  return requiredScopes.every((scope) => effectiveSet.has(scope));
}
