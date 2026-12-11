-- A second login at the same bank is allowed (multi-tenancy step 16): the same login twice is now recognised by its
-- accounts when it is connected, not by the institution. No row changes. All or nothing.
BEGIN;

DROP INDEX "PlaidItem_businessId_environment_institutionId_key";
-- was the target of the account -> login key dropped in the previous migration
DROP INDEX "PlaidItem_businessId_id_key";

COMMIT;
