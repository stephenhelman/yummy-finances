-- Tenants, users and memberships (multi-tenancy step 3). Only adds: no column or row is removed, so the code that is
-- live today keeps working after this has run. All or nothing.
BEGIN;

-- The backfill makes THE existing business the shop. With more than one it would be a guess, so stop.
DO $$
BEGIN
  IF (SELECT count(*) FROM "Business") > 1 THEN
    RAISE EXCEPTION 'expected at most one Business row before this migration, found %', (SELECT count(*) FROM "Business");
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "TenantType" AS ENUM ('BUSINESS', 'PERSONAL');

-- CreateEnum
CREATE TYPE "IncomeSource" AS ENUM ('POS', 'BANK', 'NONE');

-- CreateEnum
CREATE TYPE "MembershipRole" AS ENUM ('OWNER', 'ADMIN', 'VIEWER');

-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "autoSend" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "incomeSource" "IncomeSource",
ADD COLUMN     "reportRecipients" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "salesTaxExpectedRateBps" INTEGER,
ADD COLUMN     "salesTaxWarnRateBps" INTEGER,
ADD COLUMN     "slug" TEXT,
ADD COLUMN     "type" "TenantType",
ADD COLUMN     "workbookName" TEXT;

-- Backfill: the shop is tenant 1. autoSend = true keeps today's behaviour, where REPORTS_AUTO_SEND alone turns the
-- monthly jobs on. updatedAt is left as it was.
UPDATE "Business" SET
  "type" = 'BUSINESS',
  "slug" = 'shop',
  "incomeSource" = 'POS',
  "reportRecipients" = array_remove(ARRAY["ownerEmail", NULLIF("ccEmail", '')], NULL),
  "workbookName" = 'Yummy Finances',
  "autoSend" = true,
  "salesTaxExpectedRateBps" = 825,
  "salesTaxWarnRateBps" = 850;

ALTER TABLE "Business" ALTER COLUMN "type" SET NOT NULL,
ALTER COLUMN "slug" SET NOT NULL,
ALTER COLUMN "incomeSource" SET NOT NULL;

-- AlterTable
ALTER TABLE "PlaidItem" ADD COLUMN     "ownerUserId" TEXT;

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "isPlatformAdmin" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Membership" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "role" "MembershipRole" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Membership_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE INDEX "Membership_businessId_idx" ON "Membership"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Membership_userId_businessId_key" ON "Membership"("userId", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Business_slug_key" ON "Business"("slug");

-- CreateIndex
CREATE INDEX "PlaidItem_ownerUserId_idx" ON "PlaidItem"("ownerUserId");

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlaidItem" ADD CONSTRAINT "PlaidItem_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rules Prisma cannot express
ALTER TABLE "Business" ADD CONSTRAINT "Business_slug_format" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length("slug") <= 40);
ALTER TABLE "Business" ADD CONSTRAINT "Business_personal_sends_nothing" CHECK (
  "type" <> 'PERSONAL' OR ("workbookName" IS NULL AND NOT "autoSend" AND coalesce(cardinality("reportRecipients"), 0) = 0)
);
ALTER TABLE "User" ADD CONSTRAINT "User_email_lowercase" CHECK ("email" = lower("email"));

COMMIT;
