-- A card purchase on a checking statement prints the day it was made as well as the day it posted (V2.0 step 5b). The
-- line keeps both. A nullable column: no existing row changes, and the deployed app keeps working with it.
ALTER TABLE "StatementLine" ADD COLUMN "txnDate" DATE;
