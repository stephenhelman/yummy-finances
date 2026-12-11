-- Reports, recipients and jobs per tenant (multi-tenancy step 14). No row changes. All or nothing.
BEGIN;

-- Recipients come from reportRecipients now; the old column stays (unread) until step 19
ALTER TABLE "Business" ALTER COLUMN "ownerEmail" DROP NOT NULL;

-- Two tenants must never write the same workbook
CREATE UNIQUE INDEX "Business_workbookName_key" ON "Business"("workbookName");
-- and no tenant may take the name another's TEST reports go to
ALTER TABLE "Business" ADD CONSTRAINT "Business_workbook_not_test" CHECK ("workbookName" IS NULL OR "workbookName" !~* ' TEST *$');

-- Locks on things that aren't one tenant's: a bank login being synced, a person connecting a bank
CREATE TABLE "AppLock" (
    "key" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "AppLock_pkey" PRIMARY KEY ("key")
);

COMMIT;
