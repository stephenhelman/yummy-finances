// The command-line equivalent of POST /api/admin/import-clover-connector, for the DEV database only.
// Usage: npm run clover:import-connector -- --target dev
import "dotenv/config";
import { db } from "../src/lib/db";
import { importCloverConnector } from "../src/lib/clover/import";
import { checkGuard } from "../src/lib/predeploy-guard";
import { systemScope } from "../src/lib/system/scope";
import { scriptTenant } from "./lib/tenant-arg";

async function main() {
  const t = process.argv.indexOf("--target");
  if (process.argv[t + 1] !== "dev") throw new Error("Usage: npm run clover:import-connector -- --target dev (production imports through the deployed route)");
  const g = checkGuard({ target: "dev", directUrl: process.env.DIRECT_URL, databaseUrl: process.env.DATABASE_URL, allow: { prod: process.env.YUMMY_PROD_ENDPOINT, dev: process.env.YUMMY_DEV_ENDPOINT } });
  if (!g.ok) throw new Error(`REFUSED, not the dev database: ${g.reason}. Nothing was run.`);
  console.log(`Target: dev\nDB endpoint: ${g.endpoint}`);
  const business = await scriptTenant(db, { shopOnly: "the Clover credentials in env are the shop's" });
  console.log(JSON.stringify(await importCloverConnector(systemScope(business.id).db, business.id)));
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect().catch(() => {}));
