-- Signing in is not about a tenant (multi-tenancy step 6). Only relaxes two columns, so the code that is live today, which
-- still writes both, keeps working: before the new code is deployed and after a rollback. All or nothing.
BEGIN;

-- DropIndex
DROP INDEX "LoginToken_businessId_email_idx";

-- AlterTable
ALTER TABLE "LoginToken" ALTER COLUMN "businessId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "AuditLog" ALTER COLUMN "businessId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "LoginToken_email_idx" ON "LoginToken"("email");

-- Sign-in rows recorded against the shop only because the column was required
UPDATE "LoginToken" SET "businessId" = NULL;
UPDATE "AuditLog" SET "businessId" = NULL
  WHERE "action" IN ('login_passcode_failed', 'login_passcode_locked', 'login_passcode_ok', 'auth.fallback_used');

-- A rule Prisma cannot express: only sign-in events may be without a tenant
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_tenant_unless_sign_in" CHECK (
  "businessId" IS NOT NULL OR "action" IN ('login_passcode_failed', 'login_passcode_locked', 'login_passcode_ok', 'auth.fallback_used')
);

COMMIT;
