// The Clover client for the read-only probe scripts: `--tenant <slug>`'s own, like every other Clover call.
import { loadClover } from "../../src/lib/clover/credentials";
import { db } from "../../src/lib/db";
import { systemScope } from "../../src/lib/system/scope";
import { scriptTenant } from "./tenant-arg";

export async function probeClient() {
  const business = await scriptTenant(db);
  const clover = await loadClover(systemScope(business.id).db, business);
  await db.$disconnect();
  if (!clover) console.log("No POS connected for this tenant. Nothing to probe.");
  return clover?.client ?? null;
}
