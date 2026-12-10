// The dev equivalent of POST /api/admin/bootstrap-tenants. Production uses the route (DEPLOY.md).
// Usage: npm run tenants:bootstrap -- --target dev [--platform-admin <email>] [--owner <email>] [--force]
// An address not given as a flag is asked for. Refuses unless DIRECT_URL and DATABASE_URL are the allowlisted dev endpoint.
import "dotenv/config";
import { createInterface } from "node:readline/promises";
import { bootstrapTenants } from "../src/lib/bootstrap-tenants";
import { db } from "../src/lib/db";
import { adminEmails } from "../src/lib/env";
import { checkGuard } from "../src/lib/predeploy-guard";
import { scriptTenant } from "./lib/tenant-arg";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer;
}

async function main() {
  if (flag("--target") !== "dev") throw new Error("Usage: npm run tenants:bootstrap -- --target dev (production uses the API route)");
  const g = checkGuard({ target: "dev", directUrl: process.env.DIRECT_URL, databaseUrl: process.env.DATABASE_URL, allow: { prod: process.env.YUMMY_PROD_ENDPOINT, dev: process.env.YUMMY_DEV_ENDPOINT } });
  if (!g.ok) throw new Error(`not the dev database: ${g.reason}`);
  console.log(`DB endpoint: ${g.endpoint}`);
  await scriptTenant(db, { shopOnly: "it sets up the shop's first users" });

  const report = await bootstrapTenants(
    db,
    {
      platformAdminEmail: flag("--platform-admin") ?? (await ask("Platform admin email: ")),
      ownerEmail: flag("--owner") ?? (await ask("Owner email: ")),
      force: process.argv.includes("--force"),
    },
    { allowed: adminEmails(), actor: "bootstrap-script" },
  );
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect().catch(() => {}));
