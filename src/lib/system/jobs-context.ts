// The tenants that system routes (crons, release, backfill, bootstrap) work on. They are named explicitly: today only the
// shop, because the environment's Clover and Apps Script settings are the shop's. Per-tenant settings (build step 14) turn
// this into a list.
import { db } from "@/lib/db";
import { bootstrapTenants } from "@/lib/system/bootstrap-tenants";
import { systemScope, type TenantScope } from "@/lib/system/scope";
import { findShopTenant, type Tenant } from "@/lib/tenant";

export async function shopJob(): Promise<{ business: Tenant; scope: TenantScope } | null> {
  const business = await findShopTenant(db);
  return business ? { business, scope: systemScope(business.id) } : null;
}

/** Creating the first users and memberships is not inside any one tenant. */
export const runBootstrap = (body: unknown, options: Parameters<typeof bootstrapTenants>[2]) => bootstrapTenants(db, body, options);
