-- Each bank account has its own tenant, which may differ from its login's (multi-tenancy step 15). No row changes.
-- The deployed app keeps working with this: it only ever writes assigned rows. All or nothing.
BEGIN;

-- null = unassigned
ALTER TABLE "BankAccount" ALTER COLUMN "businessId" DROP NOT NULL;
ALTER TABLE "BankTransaction" ALTER COLUMN "businessId" DROP NOT NULL;
-- a bank login belongs to a person; its tenant column is legacy now
ALTER TABLE "PlaidItem" ALTER COLUMN "businessId" DROP NOT NULL;

-- An account no longer has to share its login's tenant
ALTER TABLE "BankAccount" DROP CONSTRAINT "BankAccount_businessId_plaidItemId_fkey";
ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_plaidItemId_fkey" FOREIGN KEY ("plaidItemId") REFERENCES "PlaidItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The (businessId, accountId) key is not checked when businessId is null, so the account needs its own
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "BankAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- An unassigned row belongs to nobody's books: nothing may have classified it or counted it
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_unassigned_is_blank" CHECK (
  "businessId" IS NOT NULL OR (
    "kind" IS NULL AND "categoryId" IS NULL AND "categorySource" = 'NONE' AND "ruleId" IS NULL AND "pairId" IS NULL
    AND NOT "isLate" AND "adjustmentMonth" IS NULL AND "adjustmentBaseCents" IS NULL
  )
);

-- A transaction's tenant is its account's, including "none": the foreign keys can't say that when one side is null
CREATE FUNCTION "bank_transaction_follows_account"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."businessId" IS DISTINCT FROM (SELECT "businessId" FROM "BankAccount" WHERE "id" = NEW."accountId") THEN
    RAISE EXCEPTION 'transaction tenant differs from its account''s tenant';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "BankTransaction_follows_account" BEFORE INSERT OR UPDATE OF "businessId", "accountId" ON "BankTransaction"
  FOR EACH ROW EXECUTE FUNCTION "bank_transaction_follows_account"();

COMMIT;
