-- Which row counts instead of a superseded Plaid or statement row (V2.0 step 10), so neither is matched a second time.
-- A nullable column: no existing row changes, and the deployed app keeps working with it.
ALTER TABLE "BankTransaction" ADD COLUMN "supersededById" TEXT;
