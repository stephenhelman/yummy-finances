// Connects a SANDBOX bank to the dev DB through the real connectItem() path and leaves it connected.
// Usage: npm run plaid:sandbox-connect [-- --user=user_transactions_dynamic]
// Default user is Plaid's dynamic-transactions user (history that changes on each sync).
import "dotenv/config";
import { db } from "../src/lib/db";
import { getPlaid, plaidErrorSummary } from "../src/lib/plaid";
import { connectSandboxBank } from "./lib/sandbox-bank";
import { scriptTenant } from "./lib/tenant-arg";

async function main() {
  const { env } = getPlaid();
  if (env !== "sandbox") throw new Error("sandbox only");
  const user = process.argv.find((a) => a.startsWith("--user="))?.slice(7) ?? "user_transactions_dynamic";
  const business = await scriptTenant(db);
  const { item } = await connectSandboxBank(db, business.id, { username: user });
  console.log(`Connected sandbox bank "${item.institutionName}" as ${user}, as the business's owner, with its accounts assigned to ${business.slug}. (Remove with: npm run plaid:sandbox-remove)`);
}
main()
  .catch((e) => {
    console.error("FAILED:", plaidErrorSummary(e));
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
