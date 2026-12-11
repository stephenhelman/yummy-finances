// One tenant's bank connections: the logins that have at least one account in this tenant, and only those accounts. A bank
// login belongs to a person, so a tenant can look at it, sync it and see who can reconnect it, but not connect, reconnect or
// remove it (that is /banks, user-banks.ts). Writes need OWNER or ADMIN.
import type { MembershipRole, PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { itemOps } from "@/lib/system/bank-items";
import { TenantViolation, type TenantContext } from "@/lib/system/tenant-db";

const canWrite = (role: MembershipRole) => role === "OWNER" || role === "ADMIN";

export function tenantBanks(ctx: TenantContext, client: PrismaClient = db) {
  const { businessId, role } = ctx;
  if (typeof businessId !== "string" || !businessId) throw new TenantViolation("tenantBanks needs a businessId");
  const limit = { accounts: { some: { businessId } } };

  return {
    ...itemOps(limit, canWrite(role), "bank connections", client),
    /** Oldest first. Without `env`, every Plaid environment. */
    list: (env?: string) => client.plaidItem.findMany({ where: { ...limit, environment: env }, orderBy: { createdAt: "asc" } }),
    /** With this tenant's accounts only, and who owns the login (the person who can reconnect it). */
    listWithAccounts: (env: string) =>
      client.plaidItem.findMany({
        where: { ...limit, environment: env },
        orderBy: { createdAt: "asc" },
        include: { accounts: { where: { businessId }, orderBy: { name: "asc" } }, ownerUser: { select: { name: true, email: true } } },
      }),
    listOtherEnvironments: (env: string) => client.plaidItem.findMany({ where: { ...limit, environment: { not: env } }, select: { environment: true, institutionName: true } }),
  };
}

export type TenantBanks = ReturnType<typeof tenantBanks>;
