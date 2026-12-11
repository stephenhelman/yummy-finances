-- A row and the row it points at belong to the same tenant, and Clover ids are unique per tenant (multi-tenancy step 10).
-- No column or row changes. All or nothing.
BEGIN;

-- DropForeignKey
ALTER TABLE "BankAccount" DROP CONSTRAINT "BankAccount_plaidItemId_fkey";

-- DropForeignKey
ALTER TABLE "Category" DROP CONSTRAINT "Category_groupId_fkey";

-- DropForeignKey
ALTER TABLE "Rule" DROP CONSTRAINT "Rule_categoryId_fkey";

-- DropForeignKey
ALTER TABLE "BankTransaction" DROP CONSTRAINT "BankTransaction_accountId_fkey";

-- DropForeignKey
ALTER TABLE "BankTransaction" DROP CONSTRAINT "BankTransaction_categoryId_fkey";

-- DropForeignKey
ALTER TABLE "BankTransaction" DROP CONSTRAINT "BankTransaction_ruleId_fkey";

-- DropForeignKey
ALTER TABLE "CloverRefund" DROP CONSTRAINT "CloverRefund_paymentId_fkey";

-- DropForeignKey
ALTER TABLE "Settlement" DROP CONSTRAINT "Settlement_bankTransactionId_fkey";

-- DropIndex
DROP INDEX "CloverPayment_cloverId_key";

-- DropIndex
DROP INDEX "CloverRefund_cloverId_key";

-- CreateIndex
CREATE UNIQUE INDEX "PlaidItem_businessId_id_key" ON "PlaidItem"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "BankAccount_businessId_id_key" ON "BankAccount"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CategoryGroup_businessId_id_key" ON "CategoryGroup"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Category_businessId_id_key" ON "Category"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Rule_businessId_id_key" ON "Rule"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransaction_businessId_id_key" ON "BankTransaction"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CloverPayment_businessId_id_key" ON "CloverPayment"("businessId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CloverPayment_businessId_cloverId_key" ON "CloverPayment"("businessId", "cloverId");

-- CreateIndex
CREATE UNIQUE INDEX "CloverRefund_businessId_cloverId_key" ON "CloverRefund"("businessId", "cloverId");

-- CreateIndex
CREATE UNIQUE INDEX "Settlement_businessId_bankTransactionId_key" ON "Settlement"("businessId", "bankTransactionId");

-- AddForeignKey
ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_businessId_plaidItemId_fkey" FOREIGN KEY ("businessId", "plaidItemId") REFERENCES "PlaidItem"("businessId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Category" ADD CONSTRAINT "Category_businessId_groupId_fkey" FOREIGN KEY ("businessId", "groupId") REFERENCES "CategoryGroup"("businessId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Rule" ADD CONSTRAINT "Rule_businessId_categoryId_fkey" FOREIGN KEY ("businessId", "categoryId") REFERENCES "Category"("businessId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_businessId_accountId_fkey" FOREIGN KEY ("businessId", "accountId") REFERENCES "BankAccount"("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_businessId_categoryId_fkey" FOREIGN KEY ("businessId", "categoryId") REFERENCES "Category"("businessId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_businessId_ruleId_fkey" FOREIGN KEY ("businessId", "ruleId") REFERENCES "Rule"("businessId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "CloverRefund" ADD CONSTRAINT "CloverRefund_businessId_paymentId_fkey" FOREIGN KEY ("businessId", "paymentId") REFERENCES "CloverPayment"("businessId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Settlement" ADD CONSTRAINT "Settlement_businessId_bankTransactionId_fkey" FOREIGN KEY ("businessId", "bankTransactionId") REFERENCES "BankTransaction"("businessId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The same checks that were run read-only before this was written. Any mismatch rolls everything back.
-- pairId has no foreign key (see the schema), so this is the only place the database checks it.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(what || ': ' || n, ', ') INTO bad FROM (
    SELECT 'BankAccount.plaidItemId' AS what, count(*) AS n FROM "BankAccount" c JOIN "PlaidItem" p ON p."id" = c."plaidItemId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'BankTransaction.accountId' AS what, count(*) AS n FROM "BankTransaction" c JOIN "BankAccount" p ON p."id" = c."accountId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'BankTransaction.categoryId' AS what, count(*) AS n FROM "BankTransaction" c JOIN "Category" p ON p."id" = c."categoryId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'BankTransaction.ruleId' AS what, count(*) AS n FROM "BankTransaction" c JOIN "Rule" p ON p."id" = c."ruleId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'BankTransaction.pairId' AS what, count(*) AS n FROM "BankTransaction" c JOIN "BankTransaction" p ON p."id" = c."pairId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'Rule.categoryId' AS what, count(*) AS n FROM "Rule" c JOIN "Category" p ON p."id" = c."categoryId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'Category.groupId' AS what, count(*) AS n FROM "Category" c JOIN "CategoryGroup" p ON p."id" = c."groupId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'CloverRefund.paymentId' AS what, count(*) AS n FROM "CloverRefund" c JOIN "CloverPayment" p ON p."id" = c."paymentId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'Settlement.bankTransactionId' AS what, count(*) AS n FROM "Settlement" c JOIN "BankTransaction" p ON p."id" = c."bankTransactionId" WHERE c."businessId" IS DISTINCT FROM p."businessId"
    UNION ALL
    SELECT 'CloverPayment duplicate (businessId, cloverId)', count(*) FROM (SELECT 1 FROM "CloverPayment" GROUP BY "businessId", "cloverId" HAVING count(*) > 1) d
    UNION ALL
    SELECT 'CloverRefund duplicate (businessId, cloverId)', count(*) FROM (SELECT 1 FROM "CloverRefund" GROUP BY "businessId", "cloverId" HAVING count(*) > 1) d
  ) checks WHERE n > 0;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'tenant mismatch: %', bad;
  END IF;
END $$;

COMMIT;
