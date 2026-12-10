// `--tenant <slug>` for every script that works on one tenant's data. Without it a script uses the shop and says so.
import type { PrismaClient } from "../../src/generated/prisma/client";
import { SHOP_SLUG, getTenant, type Tenant } from "../../src/lib/tenant";

export type TenantArg = { slug: string; explicit: boolean };

export function parseTenantArg(argv: readonly string[]): TenantArg {
  const found: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tenant") found.push(argv[++i] ?? "");
    else if (argv[i].startsWith("--tenant=")) found.push(argv[i].slice("--tenant=".length));
  }
  if (!found.length) return { slug: SHOP_SLUG, explicit: false };
  // a mistyped command must never quietly fall back to the shop
  if (found.length > 1 || !found[0] || found[0].startsWith("--")) throw new Error("Usage: --tenant <slug> (once)");
  return { slug: found[0], explicit: true };
}

const announce = (a: TenantArg, name?: string) =>
  console.log(`Tenant: ${a.slug}${name ? ` (${name})` : ""}${a.explicit ? "" : `. No --tenant given, so using the shop ("${SHOP_SLUG}").`}`);

/**
 * For scripts that depend on something only the shop has (its Clover credentials in env, its rules, the accountant's
 * template): any other tenant is refused before anything runs. No database needed.
 */
export function requireShopArg(argv: readonly string[], why: string): TenantArg {
  const arg = parseTenantArg(argv);
  if (arg.slug !== SHOP_SLUG) throw new Error(`REFUSED: this script only runs for the "${SHOP_SLUG}" tenant (${why}).`);
  return arg;
}

/** Resolves and announces the tenant. Pass `shopOnly` (the reason) to refuse every other tenant. */
export async function scriptTenant(client: Pick<PrismaClient, "business">, opts: { argv?: readonly string[]; shopOnly?: string } = {}): Promise<Tenant> {
  const argv = opts.argv ?? process.argv.slice(2);
  const arg = opts.shopOnly ? requireShopArg(argv, opts.shopOnly) : parseTenantArg(argv);
  const tenant = await getTenant(client, arg.slug);
  announce(arg, tenant.name);
  return tenant;
}

/** The same for a script with no database at all (the Clover probes). */
export function shopOnlyWithoutDb(why: string, argv: readonly string[] = process.argv.slice(2)): void {
  announce(requireShopArg(argv, why));
}
