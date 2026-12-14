-- A statement and its lines are in the books their account is in, including "none" (V2.0 step 5b). The composite foreign keys
-- are not checked when businessId is null, so, as for transactions, a trigger says it. (NOT NULL would not do: a
-- statement-only account can be moved to nobody, and its statements go with it.) And supersededById names a real row.
-- No existing row changes. All or nothing.
BEGIN;

CREATE FUNCTION "statement_document_follows_account"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."businessId" IS DISTINCT FROM (SELECT "businessId" FROM "BankAccount" WHERE "id" = NEW."accountId") THEN
    RAISE EXCEPTION 'statement tenant differs from its account''s tenant';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "StatementDocument_follows_account" BEFORE INSERT OR UPDATE OF "businessId", "accountId" ON "StatementDocument"
  FOR EACH ROW EXECUTE FUNCTION "statement_document_follows_account"();

CREATE FUNCTION "statement_line_follows_document"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."businessId" IS DISTINCT FROM (SELECT "businessId" FROM "StatementDocument" WHERE "id" = NEW."documentId") THEN
    RAISE EXCEPTION 'statement line tenant differs from its document''s tenant';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "StatementLine_follows_document" BEFORE INSERT OR UPDATE OF "businessId", "documentId" ON "StatementLine"
  FOR EACH ROW EXECUTE FUNCTION "statement_line_follows_document"();

CREATE INDEX "BankTransaction_supersededById_idx" ON "BankTransaction"("supersededById");
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_supersededById_fkey" FOREIGN KEY ("supersededById") REFERENCES "BankTransaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
