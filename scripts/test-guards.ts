// Two rules about database access, enforced on the source:
//  1. only src/lib/system/ imports the raw client (ESLint, eslint.config.mjs);
//  2. raw SQL ($queryRaw / $executeRaw) is written only in the files listed here (a source scan).
// Each is also shown to fire, so a mistake in the rule itself can't pass quietly.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ESLint } from "eslint";

/** Raw SQL in the app: file -> why. */
const RAW_SQL_APP: Record<string, string> = {
  "src/lib/system/app-lock.ts": "locks on bank logins and people: one atomic upsert, no tenant data",
  "src/lib/system/job-lock.ts": "job locks: one atomic upsert, filtered by the businessId it is given",
  "src/lib/system/clover-refunds.ts": "refund linking: UPDATE ... FROM, filtered by the businessId it is given",
  "src/lib/system/preflight.ts": "reads no tenant data: SELECT 1, and Prisma's own migrations table",
};

/** Raw SQL in command-line tools and tests, none of which serve a request. */
const RAW_SQL_SCRIPTS: Record<string, string> = {
  "scripts/analyze-merchants.ts": "SET TRANSACTION READ ONLY",
  "scripts/propose-category-mapping.ts": "SET TRANSACTION READ ONLY",
  "scripts/rules-dry-run.ts": "SET TRANSACTION READ ONLY",
  "scripts/zelle-recipients.ts": "SET TRANSACTION READ ONLY",
  "scripts/rehearse-release.ts": "dev-only rehearsal, rolled back, filtered by businessId",
  "scripts/archive/rehearse-category-release.ts": "retired rehearsal",
  "scripts/test-neon-trigger.ts": "tests a database trigger",
  "scripts/test-tenant-db.ts": "proves a tenant client refuses raw SQL",
  "scripts/test-guards.ts": "this file",
};

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "generated" || f === "node_modules" ? [] : files(p);
    return /\.(ts|tsx|mts|js|mjs)$/.test(f) ? [relative(process.cwd(), p)] : [];
  });

const RAW_SQL = /\$(queryRaw|executeRaw)(Unsafe)?\b/;

async function main() {
  const source = [...files("src"), ...files("scripts")].map((rel) => ({ rel, text: readFileSync(rel, "utf8") }));
  const app = source.filter((f) => f.rel.startsWith("src/"));

  // ---- raw SQL
  const allowed = { ...RAW_SQL_APP, ...RAW_SQL_SCRIPTS };
  const withRaw = source.filter((f) => RAW_SQL.test(f.text)).map((f) => f.rel);
  assert.deepEqual(withRaw.filter((rel) => !(rel in allowed)), [], "raw SQL outside the allowlisted helpers (scripts/test-guards.ts)");
  assert.deepEqual(Object.keys(allowed).filter((rel) => !withRaw.includes(rel)), [], "allowlisted for raw SQL but has none: remove it");
  for (const probe of ["db.$queryRaw`SELECT 1`", "tx.$executeRaw`DELETE`", "x.$queryRawUnsafe(q)", "x.$executeRawUnsafe(q)"]) assert.ok(RAW_SQL.test(probe), probe);

  // ---- ways round the import rule that ESLint's import check doesn't see
  const outside = app.filter((f) => !f.rel.startsWith("src/lib/system/") && f.rel !== "src/lib/db.ts");
  assert.deepEqual(outside.filter((f) => /(import|require)\(\s*["'`][^"'`]*(lib\/db|\.\/db)["'`]/.test(f.text)).map((f) => f.rel), [], "dynamic import of the raw client");
  assert.deepEqual(outside.filter((f) => /new\s+PrismaClient\b/.test(f.text)).map((f) => f.rel), [], "a second raw client");
  assert.deepEqual(
    app.filter((f) => f.rel.startsWith("src/lib/system/") && /export\s*(\*|\{[^}]*\bdb\b[^}]*\})\s*(from\s*["'][^"']*\/db["'])?/.test(f.text)).map((f) => f.rel),
    [],
    "a system module hands the raw client on",
  );

  // ---- the ESLint rule: clean on the source, and it fires
  const eslint = new ESLint();
  const restricted = (results: ESLint.LintResult[]) =>
    results.flatMap((r) => r.messages.filter((m) => m.ruleId === "no-restricted-imports").map((m) => `${relative(process.cwd(), r.filePath)}:${m.line} ${m.message}`));
  assert.deepEqual(restricted(await eslint.lintFiles(["src"])), []);
  const fires = async (code: string, filePath: string) => restricted(await eslint.lintText(code, { filePath })).length > 0;
  const raw = (from: string) => `import { db } from "${from}";\nexport const x = db;\n`;
  for (const [from, at] of [["@/lib/db", "src/app/t/[slug]/page.tsx"], ["@/lib/db", "src/app/api/cron/x/route.ts"], ["@/lib/db", "src/lib/new-feature.ts"], ["./db", "src/lib/new-feature.ts"], ["../db", "src/lib/report/new.ts"], ["@/lib/db", "src/components/x.tsx"]]) {
    assert.ok(await fires(raw(from), at), `${at} importing ${from}`);
  }
  assert.ok(!(await fires(raw("@/lib/db"), "src/lib/system/new.ts")), "the system folder may");
  for (const [name, mod] of [["systemScope", "scope"], ["tenantScope", "scope"], ["tenantDb", "tenant-db"], ["tenantBanks", "tenant-banks"], ["userBanks", "user-banks"], ["tenantSettings", "tenant-settings"], ["tenantMembers", "tenant-members"], ["shopJob", "jobs-context"]]) {
    assert.ok(await fires(`import { ${name} } from "@/lib/system/${mod}";\nexport const x = ${name};\n`, "src/app/banks/page.tsx"), `a page building its own scope with ${name}`);
  }
  assert.ok(!(await fires('import type { TenantDb } from "@/lib/system/tenant-db";\nexport type X = TenantDb;\n', "src/app/t/[slug]/page.tsx")), "types are fine");
  console.log("ok  guards: raw client only in src/lib/system, raw SQL only in listed helpers");
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
