// Who belongs to one tenant, as far as the app needs: their addresses, to send them its mail. Membership is deliberately not
// on the tenant client (it says who may open a tenant), so this is the only way a tenant's code reaches it.
import type { MembershipRole, PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { TenantViolation, type TenantContext } from "@/lib/system/tenant-db";

export function tenantMembers(ctx: TenantContext, client: PrismaClient = db) {
  const { businessId } = ctx;
  if (typeof businessId !== "string" || !businessId) throw new TenantViolation("tenantMembers needs a businessId");
  return {
    async emails(roles: readonly MembershipRole[]): Promise<string[]> {
      const rows = await client.membership.findMany({ where: { businessId, role: { in: [...roles] } }, select: { user: { select: { email: true } } }, orderBy: { createdAt: "asc" } });
      return [...new Set(rows.map((r) => r.user.email))];
    },
  };
}

export type TenantMembers = ReturnType<typeof tenantMembers>;
