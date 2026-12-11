// The migrations and prisma/schema.prisma must describe the same database: apply every migration to a throwaway Postgres
// (PGlite) and let Prisma diff it against the schema. Reads no .env database URL and reaches no real database.
// (Check constraints and triggers are invisible to Prisma; test-migrations covers those.)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

async function main() {
  const pg = new PGlite();
  const dir = join(process.cwd(), "prisma", "migrations");
  for (const m of readdirSync(dir).filter((d) => /^\d+_/.test(d)).sort()) await pg.exec(readFileSync(join(dir, m, "migration.sql"), "utf8"));
  const port = 20000 + (process.pid % 20000);
  const server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port });
  await server.start();

  // DIRECT_URL is set here, so prisma.config.ts's dotenv cannot replace it with a real one
  const url = `postgresql://postgres@127.0.0.1:${port}/postgres?sslmode=disable`;
  const diff = () =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(
        "npx",
        ["prisma", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script", "--exit-code"],
        { env: { ...process.env, DIRECT_URL: url, DATABASE_URL: url }, timeout: 120_000 },
        (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, out: `${stdout}\n${stderr}` }),
      );
    });
  try {
    const same = await diff();
    assert.equal(same.code, 0, `schema.prisma and the migrations differ:\n${same.out}`);
    // and the check can fail: take one tenant-matching key away and it must say so
    await pg.exec(`ALTER TABLE "Rule" DROP CONSTRAINT "Rule_businessId_categoryId_fkey"`);
    const drifted = await diff();
    assert.equal(drifted.code, 2, drifted.out);
    assert.match(drifted.out, /Rule_businessId_categoryId_fkey/);
  } finally {
    await server.stop();
    await pg.close();
  }
  console.log("ok  schema.prisma matches the migrations");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
