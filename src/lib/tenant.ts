import type { Business, PrismaClient } from "@/generated/prisma/client";

// The ONE place a Business row is chosen. Nothing else may take "the first business" (a test enforces it).
//
// Interim until the Business table has a `slug` column: the oldest row is the shop (it is the one the app was
// seeded with), and any later row is known by its slugified name. Only this file changes when the column lands.

export const SHOP_SLUG = "shop";

export type Tenant = Business & { slug: string };
type Client = Pick<PrismaClient, "business">;

export class UnknownTenantError extends Error {
  constructor(slug: string, known: readonly string[]) {
    super(`No tenant "${slug}". ${known.length ? `Known tenants: ${known.join(", ")}.` : "The database has no tenant yet: run the seed."}`);
    this.name = "UnknownTenantError";
  }
}

const slugify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "tenant";

/** Every tenant, oldest first, each with a unique slug. */
export async function listTenants(client: Client): Promise<Tenant[]> {
  const rows = await client.business.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const taken = new Set<string>();
  return rows.map((row, i) => {
    const base = i === 0 ? SHOP_SLUG : slugify(row.name);
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
    taken.add(slug);
    return { ...row, slug };
  });
}

export async function getTenant(client: Client, slug: string): Promise<Tenant> {
  const all = await listTenants(client);
  const hit = all.find((t) => t.slug === slug);
  if (!hit) throw new UnknownTenantError(slug, all.map((t) => t.slug));
  return hit;
}

/** The shop, or null on a database that has not been seeded. */
export async function findShopTenant(client: Client): Promise<Tenant | null> {
  return (await listTenants(client))[0] ?? null;
}

export async function getShopTenant(client: Client): Promise<Tenant> {
  return getTenant(client, SHOP_SLUG);
}
