import type { Business, PrismaClient } from "@/generated/prisma/client";

// The ONE place a Business row (a tenant) is chosen: by its slug. Nothing else may take "the first business"
// (a test enforces it).

export const SHOP_SLUG = "shop";

export type Tenant = Business;
type Client = Pick<PrismaClient, "business">;

export class UnknownTenantError extends Error {
  constructor(slug: string, known: readonly string[]) {
    super(`No tenant "${slug}". ${known.length ? `Known tenants: ${known.join(", ")}.` : "The database has no tenant yet: run the seed."}`);
    this.name = "UnknownTenantError";
  }
}

/** Every tenant, oldest first. */
export async function listTenants(client: Client): Promise<Tenant[]> {
  return client.business.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
}

export async function getTenant(client: Client, slug: string): Promise<Tenant> {
  const hit = await client.business.findUnique({ where: { slug } });
  if (!hit) throw new UnknownTenantError(slug, (await listTenants(client)).map((t) => t.slug));
  return hit;
}

/** The tenant a URL names, or null. */
export async function findTenant(client: Client, slug: string): Promise<Tenant | null> {
  return client.business.findUnique({ where: { slug } });
}

/** The shop, or null on a database that has not been seeded. */
export async function findShopTenant(client: Client): Promise<Tenant | null> {
  return client.business.findUnique({ where: { slug: SHOP_SLUG } });
}

export async function getShopTenant(client: Client): Promise<Tenant> {
  return getTenant(client, SHOP_SLUG);
}
