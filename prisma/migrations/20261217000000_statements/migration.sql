-- Uploaded statements and their lines (V2.0 step 6). Both are in the books their account is in: the same tenant-matching
-- keys as transactions, so they follow an account that moves. New tables only, plus the keys from a transaction to the line it
-- was read from; no existing row changes. The deployed app keeps working with this. All or nothing.
BEGIN;

-- CreateEnum
CREATE TYPE "StatementStatus" AS ENUM ('PREVIEW', 'IMPORTED');

-- CreateEnum
CREATE TYPE "StatementLineDisposition" AS ENUM ('IMPORTED', 'SKIPPED_OVERLAP');

-- CreateTable
CREATE TABLE "StatementDocument" (
    "id" TEXT NOT NULL,
    "businessId" TEXT,
    "accountId" TEXT NOT NULL,
    "uploadedByUserId" TEXT,
    "format" TEXT NOT NULL,
    "parserVersion" INTEGER NOT NULL,
    "last4" TEXT NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "openingCents" INTEGER NOT NULL,
    "closingCents" INTEGER NOT NULL,
    "tieOut" JSONB NOT NULL,
    "sha256" TEXT NOT NULL,
    "blobKey" TEXT,
    "byteSize" INTEGER NOT NULL,
    "pageCount" INTEGER NOT NULL,
    "status" "StatementStatus" NOT NULL DEFAULT 'PREVIEW',
    "importedAt" TIMESTAMP(3),
    "originalDeletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StatementDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StatementLine" (
    "id" TEXT NOT NULL,
    "businessId" TEXT,
    "documentId" TEXT NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "page" INTEGER NOT NULL,
    "section" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "description" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "checkNumber" TEXT,
    "disposition" "StatementLineDisposition",

    CONSTRAINT "StatementLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StatementDocument_businessId_accountId_idx" ON "StatementDocument"("businessId", "accountId");

-- CreateIndex
CREATE UNIQUE INDEX "StatementDocument_businessId_id_key" ON "StatementDocument"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "StatementDocument_accountId_sha256_key" ON "StatementDocument"("accountId", "sha256");

-- CreateIndex
CREATE INDEX "StatementLine_businessId_documentId_idx" ON "StatementLine"("businessId", "documentId");

-- CreateIndex
CREATE UNIQUE INDEX "StatementLine_businessId_id_key" ON "StatementLine"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "StatementLine_documentId_lineNo_key" ON "StatementLine"("documentId", "lineNo");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransaction_businessId_statementLineId_key" ON "BankTransaction"("businessId", "statementLineId");

-- AddForeignKey
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_statementLineId_fkey" FOREIGN KEY ("statementLineId") REFERENCES "StatementLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_businessId_statementLineId_fkey" FOREIGN KEY ("businessId", "statementLineId") REFERENCES "StatementLine"("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatementDocument" ADD CONSTRAINT "StatementDocument_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatementDocument" ADD CONSTRAINT "StatementDocument_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "BankAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatementDocument" ADD CONSTRAINT "StatementDocument_businessId_accountId_fkey" FOREIGN KEY ("businessId", "accountId") REFERENCES "BankAccount"("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatementDocument" ADD CONSTRAINT "StatementDocument_uploadedByUserId_fkey" FOREIGN KEY ("uploadedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatementLine" ADD CONSTRAINT "StatementLine_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatementLine" ADD CONSTRAINT "StatementLine_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "StatementDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatementLine" ADD CONSTRAINT "StatementLine_businessId_documentId_fkey" FOREIGN KEY ("businessId", "documentId") REFERENCES "StatementDocument"("businessId", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One imported statement per account and period (Prisma does not describe partial indexes)
CREATE UNIQUE INDEX "StatementDocument_imported_period_key" ON "StatementDocument"("accountId", "periodStart", "periodEnd") WHERE "status" = 'IMPORTED';

ALTER TABLE "StatementDocument" ADD CONSTRAINT "StatementDocument_period_order" CHECK ("periodStart" <= "periodEnd");

COMMIT;
