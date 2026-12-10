// A tenant's own Business row: reading it, and the settings a person may change. Business is not on the tenant client, so
// this is the path. Every change needs OWNER or ADMIN and is audited.
import type { PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { TenantViolation, type TenantContext } from "@/lib/system/tenant-db";

export function tenantSettings(ctx: TenantContext, client: PrismaClient = db) {
  const { businessId, role } = ctx;
  if (typeof businessId !== "string" || !businessId) throw new TenantViolation("tenantSettings needs a businessId");
  const get = () => client.business.findUniqueOrThrow({ where: { id: businessId } });

  return {
    get,

    /** Whether reports show sales tax inside revenue. Locked months are never rewritten. Returns false if already so. */
    async setSalesTaxInRevenue(value: boolean, actor: string): Promise<boolean> {
      if (role !== "OWNER" && role !== "ADMIN") throw new TenantViolation("settings: this access is read-only");
      return client.$transaction(async (tx) => {
        // the condition makes the audit entry say what actually changed
        const { count } = await tx.business.updateMany({ where: { id: businessId, salesTaxInRevenue: !value }, data: { salesTaxInRevenue: value } });
        if (count !== 1) return false;
        await tx.auditLog.create({ data: { businessId, actor, action: "business.salesTaxInRevenue", entity: "Business", entityId: businessId, payload: { from: !value, to: value } } });
        return true;
      });
    },
  };
}

export type TenantSettings = ReturnType<typeof tenantSettings>;
