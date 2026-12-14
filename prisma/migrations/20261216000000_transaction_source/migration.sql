-- Where a bank row came from (V2.0 step 3). A Plaid row is known by its Plaid id; a statement row by the statement line it
-- was read from (the table for those lines comes with the uploads, and adds the foreign key then). Every existing row is a
-- Plaid row. The deployed app keeps working with this: the default makes its inserts Plaid rows. All or nothing.
BEGIN;

CREATE TYPE "TransactionSource" AS ENUM ('PLAID', 'STATEMENT');

ALTER TABLE "BankTransaction" ADD COLUMN "source" "TransactionSource" NOT NULL DEFAULT 'PLAID';
ALTER TABLE "BankTransaction" ADD COLUMN "statementLineId" TEXT;
ALTER TABLE "BankTransaction" ALTER COLUMN "plaidTransactionId" DROP NOT NULL;

CREATE UNIQUE INDEX "BankTransaction_statementLineId_key" ON "BankTransaction"("statementLineId");

-- Each source has its own identity and only that one. A statement only lists posted transactions.
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_source_identity" CHECK (
  ("source" = 'PLAID' AND "plaidTransactionId" IS NOT NULL AND "statementLineId" IS NULL)
  OR
  ("source" = 'STATEMENT' AND "plaidTransactionId" IS NULL AND "statementLineId" IS NOT NULL AND NOT "pending" AND "pendingTransactionId" IS NULL)
);

COMMIT;
