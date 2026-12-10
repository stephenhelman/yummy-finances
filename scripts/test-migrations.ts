// Applies every migration to an in-memory Postgres (PGlite) and exercises the
// snapshot immutability trigger. No external database needed.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

async function rejects(p: Promise<unknown>, re: RegExp, msg: string) {
  await assert.rejects(p, re, msg);
}

const TENANTS = "20261209000000_tenants_users_memberships";

/** A database with every migration BEFORE the tenants one, plus `n` rows shaped like today's Business. */
async function beforeTenants(dir: string, n: number) {
  const db = new PGlite();
  for (const m of readdirSync(dir).filter((d) => /^\d+_/.test(d) && d < TENANTS).sort()) await db.exec(readFileSync(join(dir, m, "migration.sql"), "utf8"));
  for (let i = 1; i <= n; i++) {
    await db.exec(`INSERT INTO "Business"(id,name,timezone,"ownerEmail","ccEmail","updatedAt") VALUES ('b${i}','Shop ${i}','America/Denver','owner@x.com','cc@x.com','2026-01-02T03:04:05Z')`);
  }
  return db;
}

async function tenantBackfill(dir: string) {
  const sql = readFileSync(join(dir, TENANTS, "migration.sql"), "utf8");
  const business = (db: PGlite) => db.query(`SELECT * FROM "Business"`).then((r) => r.rows as Record<string, unknown>[]);

  // the one existing business becomes the shop; nothing it already had changes
  const one = await beforeTenants(dir, 1);
  const [before] = await business(one);
  await one.exec(sql);
  const [after] = await business(one);
  for (const [column, value] of Object.entries(before)) assert.deepEqual(after[column], value, `${column} unchanged`);
  assert.deepEqual(
    [after.type, after.slug, after.incomeSource, after.reportRecipients, after.workbookName, after.autoSend, after.salesTaxExpectedRateBps, after.salesTaxWarnRateBps],
    ["BUSINESS", "shop", "POS", ["owner@x.com", "cc@x.com"], "Yummy Finances", true, 825, 850],
  );

  // the database refuses what a personal tenant must never have, bad slugs and mixed-case emails
  const add = (slug: string, type: string, extra: string, value: string) =>
    one.exec(`INSERT INTO "Business"(id,name,timezone,"ownerEmail","updatedAt",type,slug,"incomeSource"${extra}) VALUES ('${slug}','n','UTC','o@x.com',now(),'${type}','${slug}','NONE'${value})`);
  await add("personal", "PERSONAL", "", "");
  await rejects(add("p1", "PERSONAL", `,"workbookName"`, `,'x'`), /personal_sends_nothing/, "personal workbook");
  await rejects(add("p2", "PERSONAL", `,"autoSend"`, ",true"), /personal_sends_nothing/, "personal auto send");
  await rejects(add("p3", "PERSONAL", `,"reportRecipients"`, `,ARRAY['a@x.com']`), /personal_sends_nothing/, "personal recipients");
  await rejects(add("Bad Slug", "BUSINESS", "", ""), /slug_format/, "slug format");
  await rejects(add("shop", "BUSINESS", "", ""), /duplicate key|unique/i, "one shop");
  await rejects(one.exec(`INSERT INTO "User"(id,email,"updatedAt") VALUES ('u1','Me@x.com',now())`), /email_lowercase/, "lowercase email");
  await one.close();

  // an empty database migrates; two businesses stop it with nothing changed
  const none = await beforeTenants(dir, 0);
  await none.exec(sql);
  await none.close();
  const two = await beforeTenants(dir, 2);
  await rejects(two.exec(sql), /expected at most one Business row/, "two businesses");
  await two.exec("ROLLBACK");
  assert.equal((await two.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'Business' AND column_name = 'slug'`)).rows.length, 0);
  await two.close();
}

async function main() {
  const db = new PGlite();
  const dir = join(process.cwd(), "prisma/migrations");
  for (const m of readdirSync(dir).filter((d) => /^\d+_/.test(d)).sort()) {
    await db.exec(readFileSync(join(dir, m, "migration.sql"), "utf8"));
    console.log(`applied ${m}`);
  }

  await db.exec(`INSERT INTO "Business"(id,name,timezone,"ownerEmail","updatedAt",type,slug,"incomeSource") VALUES ('b1','t','America/New_York','o@x.com',now(),'BUSINESS','shop','POS')`);
  await db.exec(`INSERT INTO "MonthSnapshot"(id,"businessId",month,status,"dataJson","inputsHash","updatedAt") VALUES ('s1','b1','2026-08','DRAFT','{"v":1}','h1',now())`);

  // DRAFT is editable
  await db.exec(`UPDATE "MonthSnapshot" SET "dataJson"='{"v":2}' WHERE id='s1'`);
  // Locking requires lockedAt
  await rejects(db.exec(`UPDATE "MonthSnapshot" SET status='LOCKED' WHERE id='s1'`), /requires lockedAt/, "lock w/o lockedAt");
  await db.exec(`UPDATE "MonthSnapshot" SET status='LOCKED',"lockedAt"=now() WHERE id='s1'`);

  // LOCKED: data columns immutable
  await rejects(db.exec(`UPDATE "MonthSnapshot" SET "dataJson"='{"v":3}' WHERE id='s1'`), /immutable/, "dataJson");
  await rejects(db.exec(`UPDATE "MonthSnapshot" SET "inputsHash"='zzz' WHERE id='s1'`), /immutable/, "inputsHash");
  await rejects(db.exec(`UPDATE "MonthSnapshot" SET status='DRAFT' WHERE id='s1'`), /immutable/, "unlock");
  await rejects(db.exec(`UPDATE "MonthSnapshot" SET month='2026-09' WHERE id='s1'`), /immutable/, "month");
  await rejects(db.exec(`UPDATE "MonthSnapshot" SET "lockedAt"=now() + interval '1 day' WHERE id='s1'`), /immutable/, "lockedAt"); // now() alone can equal the stored millisecond
  await rejects(db.exec(`DELETE FROM "MonthSnapshot" WHERE id='s1'`), /cannot be deleted/, "delete");
  await rejects(db.exec(`TRUNCATE "MonthSnapshot"`), /cannot be truncated/, "truncate");

  // Delivery columns stay writable
  await db.exec(`UPDATE "MonthSnapshot" SET "emailSentAt"=now(),"emailId"='e1',"pdfBlobKey"='k' WHERE id='s1'`);
  const r = await db.query<{ dataJson: { v: number }; emailId: string }>(`SELECT "dataJson","emailId" FROM "MonthSnapshot" WHERE id='s1'`);
  assert.deepEqual(r.rows[0], { dataJson: { v: 2 }, emailId: "e1" });

  // Unique (businessId, month)
  await rejects(
    db.exec(`INSERT INTO "MonthSnapshot"(id,"businessId",month,"dataJson","inputsHash","updatedAt") VALUES ('s2','b1','2026-08','{}','h',now())`),
    /duplicate key|unique/i,
    "unique month",
  );
  await db.close();
  await tenantBackfill(dir);
  console.log("migrations + snapshot trigger + tenant backfill ok");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
