import { db } from "@/lib/db";
import { getShopTenant, type Tenant } from "@/lib/tenant";

/**
 * The tenant a web request is about: pages, server actions and signed-in API routes. It is the shop until routes carry
 * the tenant slug (/t/[slug]) and membership is checked. Cron, release and backfill code does NOT use this: it names the
 * shop itself, because it is not acting for a request.
 */
export async function requestTenant(): Promise<Tenant> {
  return getShopTenant(db);
}
