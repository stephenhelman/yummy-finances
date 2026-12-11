// Everything one tenant's code may reach in the database, built from a tenant id and a role. A web request gets one from the
// URL and the membership (src/lib/system/request-tenant.ts); a job or script builds one per tenant it names.
import type { MembershipRole, PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { tenantBanks, type TenantBanks } from "@/lib/system/tenant-banks";
import { tenantMembers, type TenantMembers } from "@/lib/system/tenant-members";
import { tenantDb, type TenantContext, type TenantDb } from "@/lib/system/tenant-db";
import { tenantSettings, type TenantSettings } from "@/lib/system/tenant-settings";

export type TenantScope = { businessId: string; role: MembershipRole; db: TenantDb; banks: TenantBanks; settings: TenantSettings; members: TenantMembers };

export function tenantScope(ctx: TenantContext, client: PrismaClient = db): TenantScope {
  return { businessId: ctx.businessId, role: ctx.role, db: tenantDb(ctx, client), banks: tenantBanks(ctx, client), settings: tenantSettings(ctx, client), members: tenantMembers(ctx, client) };
}

/** For crons, release and backfill routes and scripts: no person is involved, so full access to the tenant they name. */
export const systemScope = (businessId: string, client: PrismaClient = db): TenantScope => tenantScope({ businessId, role: "OWNER" }, client);
