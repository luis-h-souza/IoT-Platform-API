-- CreateEnum
CREATE TYPE "ServiceClientStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "SecurityActorType" AS ENUM ('SERVICE_CLIENT', 'DEVICE', 'SYSTEM');

-- CreateEnum
CREATE TYPE "SecurityAuditOutcome" AS ENUM ('SUCCESS', 'DENIED', 'FAILED');

-- CreateTable
CREATE TABLE "service_clients" (
    "id" UUID NOT NULL,
    "clientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "ServiceClientStatus" NOT NULL DEFAULT 'ACTIVE',
    "scopes" TEXT[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "service_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_credentials" (
    "id" UUID NOT NULL,
    "serviceClientId" UUID NOT NULL,
    "secretHash" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "lastUsedAt" TIMESTAMPTZ(3),

    CONSTRAINT "service_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_store_grants" (
    "serviceClientId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "scopes" TEXT[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "service_store_grants_pkey" PRIMARY KEY ("serviceClientId","storeId")
);

-- CreateTable
CREATE TABLE "device_credentials" (
    "id" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "secretHash" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "lastUsedAt" TIMESTAMPTZ(3),

    CONSTRAINT "device_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_enrollments" (
    "id" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "consumedCredentialId" UUID,
    "revokedAt" TIMESTAMPTZ(3),
    "createdByServiceClientId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "device_enrollments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_audit_events" (
    "id" UUID NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorType" "SecurityActorType" NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "outcome" "SecurityAuditOutcome" NOT NULL,
    "resourceType" TEXT,
    "resourceId" TEXT,
    "reasonCode" TEXT,
    "requestId" TEXT,
    "metadata" JSONB,

    CONSTRAINT "security_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "service_clients_clientId_key" ON "service_clients"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "service_credentials_secretHash_key" ON "service_credentials"("secretHash");

-- CreateIndex
CREATE INDEX "service_credentials_serviceClientId_revokedAt_expiresAt_idx" ON "service_credentials"("serviceClientId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "service_store_grants_storeId_idx" ON "service_store_grants"("storeId");

-- CreateIndex
CREATE UNIQUE INDEX "device_credentials_secretHash_key" ON "device_credentials"("secretHash");

-- CreateIndex
CREATE INDEX "device_credentials_deviceId_revokedAt_expiresAt_idx" ON "device_credentials"("deviceId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "device_enrollments_tokenHash_key" ON "device_enrollments"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "device_enrollments_consumedCredentialId_key" ON "device_enrollments"("consumedCredentialId");

-- CreateIndex
CREATE INDEX "device_enrollments_deviceId_expiresAt_revokedAt_idx" ON "device_enrollments"("deviceId", "expiresAt", "revokedAt");

-- CreateIndex
CREATE INDEX "device_enrollments_createdByServiceClientId_idx" ON "device_enrollments"("createdByServiceClientId");

-- CreateIndex
CREATE INDEX "security_audit_events_occurredAt_idx" ON "security_audit_events"("occurredAt");

-- CreateIndex
CREATE INDEX "security_audit_events_actorType_actorId_occurredAt_idx" ON "security_audit_events"("actorType", "actorId", "occurredAt");

-- CreateIndex
CREATE INDEX "security_audit_events_resourceType_resourceId_occurredAt_idx" ON "security_audit_events"("resourceType", "resourceId", "occurredAt");

-- AddForeignKey
ALTER TABLE "service_credentials" ADD CONSTRAINT "service_credentials_serviceClientId_fkey" FOREIGN KEY ("serviceClientId") REFERENCES "service_clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_store_grants" ADD CONSTRAINT "service_store_grants_serviceClientId_fkey" FOREIGN KEY ("serviceClientId") REFERENCES "service_clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_store_grants" ADD CONSTRAINT "service_store_grants_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_credentials" ADD CONSTRAINT "device_credentials_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_enrollments" ADD CONSTRAINT "device_enrollments_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_enrollments" ADD CONSTRAINT "device_enrollments_consumedCredentialId_fkey" FOREIGN KEY ("consumedCredentialId") REFERENCES "device_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_enrollments" ADD CONSTRAINT "device_enrollments_createdByServiceClientId_fkey" FOREIGN KEY ("createdByServiceClientId") REFERENCES "service_clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CheckConstraint: consumedAt e consumedCredentialId devem ser ambos nulos ou ambos preenchidos
ALTER TABLE "device_enrollments"
ADD CONSTRAINT "device_enrollments_consumed_consistency_chk"
CHECK (("consumedAt" IS NULL) = ("consumedCredentialId" IS NULL));

-- Append-only guard para security_audit_events
CREATE OR REPLACE FUNCTION prevent_security_audit_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'security_audit_events is append-only: % is not allowed', TG_OP
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER "security_audit_events_append_only"
BEFORE UPDATE OR DELETE ON "security_audit_events"
FOR EACH ROW
EXECUTE FUNCTION prevent_security_audit_event_mutation();

CREATE TRIGGER "security_audit_events_no_truncate"
BEFORE TRUNCATE ON "security_audit_events"
FOR EACH STATEMENT
EXECUTE FUNCTION prevent_security_audit_event_mutation();
