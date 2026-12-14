-- An account can exist without a Plaid login, for statement uploads (V2.0 step 2). Such an account is owned by a person and
-- names its bank itself; a Plaid account still gets both from its login. No row changes. The deployed app keeps working with
-- this: it only ever creates Plaid accounts. All or nothing.
BEGIN;

ALTER TABLE "BankAccount" ALTER COLUMN "plaidItemId" DROP NOT NULL;
ALTER TABLE "BankAccount" ALTER COLUMN "plaidAccountId" DROP NOT NULL;
ALTER TABLE "BankAccount" ADD COLUMN "institutionName" TEXT;
ALTER TABLE "BankAccount" ADD COLUMN "ownerUserId" TEXT;

ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "BankAccount_ownerUserId_idx" ON "BankAccount"("ownerUserId");

-- One of two shapes, never a mix
ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_plaid_or_statement" CHECK (
  ("plaidItemId" IS NOT NULL AND "plaidAccountId" IS NOT NULL AND "ownerUserId" IS NULL AND "institutionName" IS NULL)
  OR
  ("plaidItemId" IS NULL AND "plaidAccountId" IS NULL AND "ownerUserId" IS NOT NULL AND "institutionName" IS NOT NULL AND btrim("institutionName") <> '')
);

COMMIT;
