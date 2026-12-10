// The command-line equivalent of POST /api/admin/bootstrap-tenants (DEPLOY.md, milestone 1).
// Usage: npm run tenants:bootstrap -- --target dev|prod [--platform-admin <email>] [--owner <email>] [--force]
// An address not given as a flag is asked for. Both must be in ADMIN_USER_EMAILS.
// Refuses unless DIRECT_URL and DATABASE_URL are both the allowlisted endpoint of the target. For prod both must be one-off
// shell variables, as for db:deploy: a value that came from .env is not accepted.
import { config } from "dotenv";
import { createInterface } from "node:readline/promises";
import { bootstrapTenants } from "../src/lib/system/bootstrap-tenants";
import { db } from "../src/lib/db";
import { adminEmails } from "../src/lib/env";
import { checkGuard } from "../src/lib/predeploy-guard";
import { scriptTenant } from "./lib/tenant-arg";

// what the shell itself set, before .env fills the gaps (it never overrides)
const fromShell = { DIRECT_URL: process.env.DIRECT_URL, DATABASE_URL: process.env.DATABASE_URL };
config({ quiet: true });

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
  const target = flag("--target");
  if (target !== "dev" && target !== "prod") throw new Error("Usage: npm run tenants:bootstrap -- --target dev|prod");
  const urls = target === "prod" ? fromShell : { DIRECT_URL: process.env.DIRECT_URL, DATABASE_URL: process.env.DATABASE_URL };
  if (!urls.DIRECT_URL || !urls.DATABASE_URL) throw new Error(`REFUSED: DIRECT_URL and DATABASE_URL must both be set${target === "prod" ? " in the shell for prod (.env is not used)" : ""}. Nothing was run.`);
  const g = checkGuard({ target, directUrl: urls.DIRECT_URL, databaseUrl: urls.DATABASE_URL, allow: { prod: process.env.YUMMY_PROD_ENDPOINT, dev: process.env.YUMMY_DEV_ENDPOINT } });
  if (!g.ok) throw new Error(`REFUSED, not the ${target} database: ${g.reason}. Nothing was run.`);
  console.log(`Target: ${target}\nDB endpoint: ${g.endpoint}`);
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
