export async function getDbNow(transaction) {
  const rows = await transaction.$queryRaw`SELECT clock_timestamp() AS "now"`;
  return rows[0]?.now instanceof Date ? rows[0].now : new Date(rows[0].now);
}

export async function lockServiceClient(transaction, serviceClientId, mode = 'SHARE') {
  const rows =
    mode === 'UPDATE'
      ? await transaction.$queryRaw`
          SELECT "id", "clientId", "name", "status", "scopes"
          FROM "service_clients"
          WHERE "id" = ${serviceClientId}::uuid
          FOR UPDATE
        `
      : await transaction.$queryRaw`
          SELECT "id", "clientId", "name", "status", "scopes"
          FROM "service_clients"
          WHERE "id" = ${serviceClientId}::uuid
          FOR SHARE
        `;

  return rows[0] ?? null;
}

export async function lockServiceCredential(transaction, credentialId, mode = 'SHARE') {
  const rows =
    mode === 'UPDATE'
      ? await transaction.$queryRaw`
          SELECT "id", "serviceClientId", "expiresAt", "revokedAt", "lastUsedAt", "createdAt"
          FROM "service_credentials"
          WHERE "id" = ${credentialId}::uuid
          FOR UPDATE
        `
      : await transaction.$queryRaw`
          SELECT "id", "serviceClientId", "expiresAt", "revokedAt", "lastUsedAt", "createdAt"
          FROM "service_credentials"
          WHERE "id" = ${credentialId}::uuid
          FOR SHARE
        `;

  return rows[0] ?? null;
}

export async function lockServiceStoreGrant(transaction, serviceClientId, storeId, mode = 'SHARE') {
  const rows =
    mode === 'UPDATE'
      ? await transaction.$queryRaw`
          SELECT "serviceClientId", "storeId", "scopes"
          FROM "service_store_grants"
          WHERE "serviceClientId" = ${serviceClientId}::uuid
            AND "storeId" = ${storeId}::uuid
          FOR UPDATE
        `
      : await transaction.$queryRaw`
          SELECT "serviceClientId", "storeId", "scopes"
          FROM "service_store_grants"
          WHERE "serviceClientId" = ${serviceClientId}::uuid
            AND "storeId" = ${storeId}::uuid
          FOR SHARE
        `;

  return rows[0] ?? null;
}

export async function lockDeviceWithStore(transaction, deviceId, mode = 'SHARE') {
  const rows =
    mode === 'UPDATE'
      ? await transaction.$queryRaw`
          SELECT
            d."id",
            d."deviceUid",
            d."name",
            d."function",
            d."status",
            d."firmwareVersion",
            d."sectorId",
            d."lastSeenAt",
            s."storeId" AS "storeId"
          FROM "devices" AS d
          INNER JOIN "sectors" AS s ON s."id" = d."sectorId"
          WHERE d."id" = ${deviceId}::uuid
          FOR UPDATE OF d
        `
      : await transaction.$queryRaw`
          SELECT
            d."id",
            d."deviceUid",
            d."name",
            d."function",
            d."status",
            d."firmwareVersion",
            d."sectorId",
            d."lastSeenAt",
            s."storeId" AS "storeId"
          FROM "devices" AS d
          INNER JOIN "sectors" AS s ON s."id" = d."sectorId"
          WHERE d."id" = ${deviceId}::uuid
          FOR SHARE OF d
        `;

  return rows[0] ?? null;
}

export async function lockDeviceEnrollment(transaction, enrollmentId) {
  const rows = await transaction.$queryRaw`
    SELECT
      "id",
      "deviceId",
      "tokenHash",
      "expiresAt",
      "consumedAt",
      "consumedCredentialId",
      "revokedAt",
      "createdByServiceClientId",
      "createdAt"
    FROM "device_enrollments"
    WHERE "id" = ${enrollmentId}::uuid
    FOR UPDATE
  `;

  return rows[0] ?? null;
}

export async function lockDeviceCredential(transaction, credentialId) {
  const rows = await transaction.$queryRaw`
    SELECT "id", "deviceId", "secretHash", "createdAt", "expiresAt", "revokedAt", "lastUsedAt"
    FROM "device_credentials"
    WHERE "id" = ${credentialId}::uuid
    FOR UPDATE
  `;

  return rows[0] ?? null;
}
