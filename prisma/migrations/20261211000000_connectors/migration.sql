-- A tenant's own POS credentials (multi-tenancy step 11). Adds one table and two enums; no existing row or column changes.
BEGIN;

-- CreateEnum
CREATE TYPE "ConnectorType" AS ENUM ('CLOVER');

-- CreateEnum
CREATE TYPE "ConnectorStatus" AS ENUM ('OK', 'ERROR', 'UNCHECKED');

-- CreateTable
CREATE TABLE "Connector" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "type" "ConnectorType" NOT NULL,
    "externalId" TEXT NOT NULL,
    "externalName" TEXT,
    "credentialsEnc" TEXT NOT NULL,
    "status" "ConnectorStatus" NOT NULL DEFAULT 'UNCHECKED',
    "lastCheckedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Connector_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Connector_businessId_type_key" ON "Connector"("businessId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "Connector_type_externalId_key" ON "Connector"("type", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "Connector_businessId_id_key" ON "Connector"("businessId", "id");

-- AddForeignKey
ALTER TABLE "Connector" ADD CONSTRAINT "Connector_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
