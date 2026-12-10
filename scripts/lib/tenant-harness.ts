// A throwaway Postgres (PGlite) built from the REAL migrations, with two tenants in it, for tests that must prove one
// tenant cannot see or change another's data. Nothing here reads .env or reaches a real database.
//
// PGlite is served on a unix socket and Prisma talks to it through the ordinary pg adapter. The client is put where
// src/lib/db looks first, so app code that imports `db` runs against it unchanged.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../src/generated/prisma/client";
import { seedTemplate } from "../../src/lib/report/seed-template";
import { markBackfillComplete } from "../../src/lib/rules/readiness";

export const MONTH = "2026-03";

export type SeededTenant = {
  id: string;
  name: string;
  accountId: string;
  ruleId: string;
  categoryId: string; // the category the rule files into
  groupId: string;
  txnIds: string[]; // one the rule matches, one nothing matches
  cloverCents: number;
  bankCents: number;
};

export type Harness = { client: PrismaClient; shop: SeededTenant; other: SeededTenant; close(): Promise<void> };

function migrationSql(): string[] {
  const dir = join(process.cwd(), "prisma", "migrations");
  return readdirSync(dir)
    .filter((d) => /^\d+_/.test(d))
    .sort()
    .map((d) => readFileSync(join(dir, d, "migration.sql"), "utf8"));
}

async function seed(client: PrismaClient, o: { name: string; slug: string; tag: string; createdAt: Date; cents: number }): Promise<SeededTenant> {
  const { id } = await client.business.create({
    data: { name: o.name, slug: o.slug, type: "BUSINESS", incomeSource: "POS", timezone: "America/Denver", ownerEmail: `${o.tag}@example.test`, createdAt: o.createdAt },
  });
  await seedTemplate(client, id);
  const category = await client.category.findFirstOrThrow({ where: { businessId: id, treatment: "PNL_EXPENSE", archived: false, groupId: { not: null } }, orderBy: { sortOrder: "asc" } });
  const rule = await client.rule.create({
    data: { businessId: id, key: "test:acme", name: "Acme", pattern: "ACME", matchType: "CONTAINS", target: "RAW", direction: "OUT", kind: "EXPENSE", categoryId: category.id, confirmed: true },
  });
  const item = await client.plaidItem.create({ data: { businessId: id, plaidItemId: `item-${o.tag}`, environment: "sandbox", accessTokenEnc: "not-a-token", institutionId: "ins_test", institutionName: "Test Bank" } });
  const account = await client.bankAccount.create({ data: { businessId: id, plaidItemId: item.id, plaidAccountId: `acct-${o.tag}`, name: `${o.name} checking`, mask: "0000", type: "depository", subtype: "checking", included: true } });
  const txnIds: string[] = [];
  for (const [i, raw] of ["ACME SUPPLY CO", "SOMETHING NOBODY KNOWS"].entries()) {
    const t = await client.bankTransaction.create({
      data: { businessId: id, accountId: account.id, plaidTransactionId: `txn-${o.tag}-${i}`, date: new Date(`${MONTH}-1${i}T00:00:00Z`), amountCents: o.cents + i, rawDescription: raw },
    });
    txnIds.push(t.id);
  }
  const at = new Date(`${MONTH}-15T18:00:00Z`);
  await client.cloverPayment.create({
    data: { businessId: id, cloverId: `pay-${o.tag}`, createdTime: at, saleTime: at, saleTimeSource: "SERVER", amountCents: o.cents * 10, result: "SUCCESS", raw: {} },
  });
  await markBackfillComplete(client, id, "test", { rows: txnIds.length });
  return { id, name: o.name, accountId: account.id, ruleId: rule.id, categoryId: category.id, groupId: category.groupId!, txnIds, cloverCents: o.cents * 10, bankCents: o.cents * 2 + 1 };
}

export async function tenantHarness(): Promise<Harness> {
  const pg = new PGlite();
  for (const sql of migrationSql()) await pg.exec(sql);

  const dir = mkdtempSync(join(tmpdir(), "tenants-"));
  const server = new PGLiteSocketServer({ db: pg, path: join(dir, ".s.PGSQL.5432") });
  await server.start();

  // one connection: PGlite is a single session. Inside $transaction, use only the transaction client.
  const client = new PrismaClient({ adapter: new PrismaPg({ host: dir, port: 5432, user: "postgres", database: "postgres", max: 1 }) });
  delete process.env.DATABASE_URL; // so nothing can fall through to a real database
  (globalThis as unknown as { prisma?: PrismaClient }).prisma = client;

  // the other tenant is OLDER on purpose: the shop is the one with the slug, not the first row
  const shop = await seed(client, { name: "Test Shop", slug: "shop", tag: "shop", createdAt: new Date("2026-01-01T00:00:00Z"), cents: 1_000 });
  const other = await seed(client, { name: "Other LLC", slug: "other-llc", tag: "other", createdAt: new Date("2025-01-01T00:00:00Z"), cents: 70_000 });

  return {
    client,
    shop,
    other,
    async close() {
      await client.$disconnect();
      await server.stop();
      await pg.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
