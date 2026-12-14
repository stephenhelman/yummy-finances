-- Moving an account re-keys its rows before their statement lines (both follow the account), so this one key is checked when
-- the transaction commits, not after each step. Same columns and actions. No row changes.
ALTER TABLE "BankTransaction" ALTER CONSTRAINT "BankTransaction_businessId_statementLineId_fkey" DEFERRABLE INITIALLY DEFERRED;
