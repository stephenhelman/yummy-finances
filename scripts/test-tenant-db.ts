// The tenant client (src/lib/tenant-db.ts) and the user client (src/lib/user-db.ts), against a throwaway database built from
// the real migrations, with two tenants. Case numbers are those of the multi-tenancy audit, section 4.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PrismaClient } from "../src/generated/prisma/client";
import { loadBankCard } from "../src/lib/dashboard";
import { systemScope } from "../src/lib/system/scope";
import { claimLock, releaseLock } from "../src/lib/system/job-lock";
import { mergeCategories, moveToGroup, previewMerge, renameCategory, renameGroup } from "../src/lib/review/category-admin";
import { prismaClassifyStore } from "../src/lib/review/prisma-store";
import { loadPeople, loadTxnViews, reviewBadgeCount } from "../src/lib/review/queries";
import { classifyManually, confirmRule, describeUndo, setRuleActive, undoLast } from "../src/lib/review/service";
import { applyRules } from "../src/lib/rules/apply";
import { lockMonth } from "../src/lib/snapshots";
import { getLastCloverSyncAt, getLastSyncSummary } from "../src/lib/sync-now";
import { SCOPED_MODELS, TenantViolation, UNSCOPED_WITH_BUSINESS_ID, tenantDb } from "../src/lib/system/tenant-db";
import { userDb } from "../src/lib/system/user-db";
import { MONTH, tenantHarness, type SeededTenant } from "./lib/tenant-harness";

/** Every model with a businessId column is either scoped or excluded for a stated reason; relation lists match the schema. */
function schemaCoverage() {
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const models = [...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)].map((m) => ({ name: m[1], fields: [...m[2].matchAll(/^ {2}(\w+)\s+(\w+)/gm)].map((f) => ({ name: f[1], type: f[2] })) }));
  const names = new Set(models.map((m) => m.name));
  assert.ok(names.size >= 17, "models found in the schema");
  const withId = models.filter((m) => m.fields.some((f) => f.name === "businessId")).map((m) => m.name);
  assert.deepEqual(withId.filter((m) => !(m in SCOPED_MODELS) && !(m in UNSCOPED_WITH_BUSINESS_ID)), [], "a model with businessId is missing from SCOPED_MODELS (src/lib/tenant-db.ts)");
  assert.deepEqual([...Object.keys(SCOPED_MODELS), ...Object.keys(UNSCOPED_WITH_BUSINESS_ID)].filter((m) => !withId.includes(m)), [], "listed, but has no businessId");
  assert.deepEqual(Object.keys(UNSCOPED_WITH_BUSINESS_ID).sort(), ["LoginToken", "Membership", "PlaidItem"], "adding an exclusion needs a decision");
  for (const m of models.filter((x) => x.name in SCOPED_MODELS)) {
    assert.deepEqual([...SCOPED_MODELS[m.name]].sort(), m.fields.filter((f) => names.has(f.type)).map((f) => f.name).sort(), `${m.name}: relation fields`);
  }
}

const refused = (p: PromiseLike<unknown>, message: RegExp) => assert.rejects(async () => await p, (e: unknown) => e instanceof TenantViolation && message.test(e.message));
const notFound = (p: PromiseLike<unknown>) => assert.rejects(async () => await p, (e: unknown) => (e as { code?: string }).code === "P2025");

/**
 * Expects a constraint error from the database (the tenant client lets a bare foreign id through). PGlite's socket drops the
 * connection after any database error, so a throwaway query is repeated until the pool has a working one again.
 */
async function rejected(client: PrismaClient, code: "P2002" | "P2003" | "P2039", p: PromiseLike<unknown>, what: string) {
  await assert.rejects(async () => await p, (e: unknown) => (e as { code?: string }).code === code, what);
  for (let i = 0; i < 5; i++) {
    try {
      await client.business.count();
      return;
    } catch {
      /* the dropped connection */
    }
  }
  throw new Error(`no connection after: ${what}`);
}

async function tenantMatching(client: PrismaClient, a: SeededTenant, b: SeededTenant, [dbA, dbB]: ReturnType<typeof tenantDb>[]) {
  const foreignKey = (p: PromiseLike<unknown>, what: string) => rejected(client, "P2003", p, what);
  /** One row of each parent and child per tenant. */
  async function rows(t: SeededTenant, tdb: ReturnType<typeof tenantDb>, tag: string) {
    const at = new Date("2026-06-10T00:00:00Z");
    const item = await client.plaidItem.findFirstOrThrow({ where: { businessId: t.id } });
    const group = await tdb.categoryGroup.create({ data: { businessId: t.id, name: `FK ${tag}` } });
    const category = await tdb.category.create({ data: { businessId: t.id, name: `FK ${tag}`, section: "OPEX", groupId: group.id } });
    const rule = await tdb.rule.create({ data: { businessId: t.id, pattern: `FK${tag}`, categoryId: category.id } });
    const account = await tdb.bankAccount.create({ data: { businessId: t.id, plaidItemId: item.id, plaidAccountId: `fk-${tag}`, name: "FK" } });
    const txn = await tdb.bankTransaction.create({ data: { businessId: t.id, accountId: account.id, plaidTransactionId: `fk-${tag}`, date: at, amountCents: 1, rawDescription: "FK" } });
    const payment = await tdb.cloverPayment.create({ data: { businessId: t.id, cloverId: `fk-${tag}`, createdTime: at, saleTime: at, saleTimeSource: "SERVER", amountCents: 1, result: "SUCCESS", raw: {} } });
    const refund = await tdb.cloverRefund.create({ data: { businessId: t.id, cloverId: `fk-${tag}`, createdTime: at, saleTime: at, saleTimeSource: "SERVER", amountCents: 1, status: "SUCCESS", raw: {} } });
    const statement = await tdb.statementDocument.create({ data: { businessId: t.id, accountId: account.id, format: "boa-checking", parserVersion: 1, last4: "0000", periodStart: at, periodEnd: at, openingCents: 0, closingCents: 0, tieOut: {}, sha256: `fk-${tag}`, byteSize: 1, pageCount: 1 } });
    const statementLine = await tdb.statementLine.create({ data: { businessId: t.id, documentId: statement.id, lineNo: 1, page: 1, section: "withdrawals", date: at, description: "FK", amountCents: 1 } });
    return { item, group, category, rule, account, txn, payment, refund, statement, statementLine };
  }
  const mine = await rows(b, dbB, "b");
  const theirs = await rows(a, dbA, "a");
  const biz = { businessId: b.id };
  const at = new Date("2026-06-11T00:00:00Z");
  let n = 0;
  const next = () => `fk-new-${++n}`;
  const txn = (extra: object) => ({ ...biz, accountId: mine.account.id, plaidTransactionId: next(), date: at, amountCents: 1, rawDescription: "FK", ...extra });
  const settlement = (bankTransactionId: string) => ({ ...biz, bankTransactionId, periodStart: at, periodEnd: at, depositCents: 1, cloverGrossCents: 1, impliedFeeCents: 0, matchStatus: "MATCHED" as const });
  const own = await dbB.settlement.create({ data: settlement(mine.txn.id) });
  const spare = await dbB.bankTransaction.create({ data: txn({}) });

  const snapshot = async () => {
    const out: unknown[] = [];
    for (const m of ["category", "categoryGroup", "rule", "bankAccount", "bankTransaction", "cloverRefund", "settlement", "statementDocument", "statementLine"] as const)
      out.push(await (client[m] as unknown as { findMany(x: object): Promise<unknown[]> }).findMany({ orderBy: { id: "asc" } }));
    return JSON.stringify(out);
  };
  const before = await snapshot();

  for (const db of [dbB, client as unknown as ReturnType<typeof tenantDb>]) {
    // transaction -> category, rule, account
    await foreignKey(db.bankTransaction.create({ data: txn({ categoryId: theirs.category.id }) }), "create txn, A's category");
    await foreignKey(db.bankTransaction.update({ where: { id: mine.txn.id }, data: { categoryId: theirs.category.id } }), "update txn, A's category");
    await foreignKey(db.bankTransaction.updateMany({ where: { ...biz, id: mine.txn.id }, data: { categoryId: theirs.category.id } }), "updateMany txn, A's category");
    await foreignKey(db.bankTransaction.create({ data: txn({ ruleId: theirs.rule.id }) }), "create txn, A's rule");
    await foreignKey(db.bankTransaction.update({ where: { id: mine.txn.id }, data: { ruleId: theirs.rule.id } }), "update txn, A's rule");
    // a row follows its account's tenant: the database's trigger says so before the key is looked at
    await rejected(client, "P2039", db.bankTransaction.create({ data: txn({ accountId: theirs.account.id }) }), "create txn, A's account");
    await rejected(client, "P2039", db.bankTransaction.update({ where: { id: mine.txn.id }, data: { accountId: theirs.account.id } }), "update txn, A's account");
    // rule -> category, category -> group
    await foreignKey(db.rule.create({ data: { ...biz, pattern: "X", categoryId: theirs.category.id } }), "create rule, A's category");
    await foreignKey(db.rule.update({ where: { id: mine.rule.id }, data: { categoryId: theirs.category.id } }), "update rule, A's category");
    await foreignKey(db.category.create({ data: { ...biz, name: next(), section: "OPEX", groupId: theirs.group.id } }), "create category, A's group");
    await foreignKey(db.category.update({ where: { id: mine.category.id }, data: { groupId: theirs.group.id } }), "update category, A's group");
    // statement -> account, line -> statement, statement row -> line
    const { format, parserVersion, last4, periodStart, periodEnd, openingCents, closingCents, byteSize, pageCount } = mine.statement;
    const copy = { ...biz, format, parserVersion, last4, periodStart, periodEnd, openingCents, closingCents, byteSize, pageCount, tieOut: {} };
    await rejected(client, "P2039", db.statementDocument.create({ data: { ...copy, sha256: next(), accountId: theirs.account.id } }), "create statement, A's account");
    await rejected(client, "P2039", db.statementLine.create({ data: { ...biz, documentId: theirs.statement.id, lineNo: 2, page: 1, section: "withdrawals", date: at, description: "X", amountCents: 1 } }), "create line, A's statement");
    await foreignKey(db.bankTransaction.create({ data: txn({ source: "STATEMENT", plaidTransactionId: null, statementLineId: theirs.statementLine.id }) }), "create statement row, A's line");
    // (an account's tenant may differ from its bank login's since step 15: that is the point, so no check there)
    // refund -> payment, settlement -> transaction
    await foreignKey(db.cloverRefund.create({ data: { ...biz, cloverId: next(), paymentId: theirs.payment.id, createdTime: at, saleTime: at, saleTimeSource: "SERVER", amountCents: 1, status: "SUCCESS", raw: {} } }), "create refund, A's payment");
    await foreignKey(db.cloverRefund.update({ where: { id: mine.refund.id }, data: { paymentId: theirs.payment.id } }), "update refund, A's payment");
    await foreignKey(db.settlement.create({ data: settlement(theirs.txn.id) }), "create settlement, A's transaction");
    await foreignKey(db.settlement.update({ where: { id: own.id }, data: { bankTransactionId: theirs.txn.id } }), "update settlement, A's transaction");
  }
  // a parent can't be moved out from under what points at it, even by the plain client
  await foreignKey(client.category.update({ where: { id: mine.category.id }, data: { businessId: a.id, name: "moved", groupId: null } }), "move a category a rule uses");
  await foreignKey(client.categoryGroup.update({ where: { id: mine.group.id }, data: { businessId: a.id, name: "moved" } }), "move a group in use");
  assert.equal(await snapshot(), before, "nothing changed");

  // an empty parent id is not checked; the tenant's own ids are accepted
  await dbB.bankTransaction.update({ where: { id: spare.id }, data: { categoryId: null, ruleId: null } });
  await dbB.bankTransaction.update({ where: { id: spare.id }, data: { categoryId: mine.category.id, ruleId: mine.rule.id } });
  await foreignKey(client.rule.delete({ where: { id: mine.rule.id } }), "delete a rule in use (it used to blank the row's ruleId)");

  await client.statementDocument.delete({ where: { id: mine.statement.id } }); // a statement would hold the account too; moving one is test-banks' case
  // moving an account takes its history along, but not while a row still points at the old tenant's category
  const loginA = theirs.item.id;
  await foreignKey(client.bankAccount.update({ where: { id: mine.account.id }, data: { businessId: a.id, plaidItemId: loginA } }), "move an account with classified rows");
  await client.settlement.delete({ where: { id: own.id } });
  await client.bankTransaction.updateMany({ where: { accountId: mine.account.id }, data: { categoryId: null, ruleId: null } });
  await client.bankAccount.update({ where: { id: mine.account.id }, data: { businessId: a.id, plaidItemId: loginA } });
  assert.deepEqual([...new Set((await client.bankTransaction.findMany({ where: { accountId: mine.account.id } })).map((r) => r.businessId))], [a.id]);

  // Clover ids are unique per tenant, no longer across tenants
  const again = (t: SeededTenant) => client.cloverPayment.create({ data: { businessId: t.id, cloverId: "fk-b", createdTime: at, saleTime: at, saleTimeSource: "SERVER", amountCents: 1, result: "SUCCESS", raw: {} } });
  await again(a);
  await rejected(client, "P2002", again(b), "the same id twice in one tenant");
}

async function main() {
  schemaCoverage();

  const h = await tenantHarness();
  const { client, shop: a, other: b } = h;
  const clientFor = (t: SeededTenant, role: "OWNER" | "ADMIN" | "VIEWER" = "ADMIN") => tenantDb({ businessId: t.id, role }, client);
  const dbA = clientFor(a);
  const dbB = clientFor(b);
  // the app's stores are typed against the plain client
  const as = (t: typeof dbA) => t as unknown as PrismaClient;
  const storeA = prismaClassifyStore(as(dbA), a.id, "a");
  const storeB = prismaClassifyStore(as(dbB), b.id, "b");

  const MODELS = ["auditLog", "bankAccount", "bankTransaction", "category", "categoryGroup", "cloverOrder", "cloverPayment", "cloverRefund", "cloverTender", "connector", "jobRun", "monthSnapshot", "rule", "settlement", "statementDocument", "statementLine"] as const;
  assert.deepEqual(MODELS.map((m) => m[0].toUpperCase() + m.slice(1)), Object.keys(SCOPED_MODELS).sort());
  /** Every row of a tenant, read without the client under test. */
  const everything = async (t: SeededTenant) => {
    const out: unknown[] = [];
    for (const m of MODELS) out.push(await (client[m] as unknown as { findMany(a: object): Promise<unknown[]> }).findMany({ where: { businessId: t.id }, orderBy: { id: "asc" } }));
    return JSON.stringify(out);
  };

  try {
    // ============ the client itself
    for (const bad of [undefined, "", null]) assert.throws(() => tenantDb({ businessId: bad as unknown as string, role: "ADMIN" }, client), TenantViolation);

    // reads without any businessId see one tenant only
    assert.deepEqual((await dbB.bankTransaction.findMany()).map((t) => t.id).sort(), [...b.txnIds].sort());
    assert.equal(await dbB.bankTransaction.count(), 2);
    assert.equal((await dbB.bankTransaction.aggregate({ _sum: { amountCents: true } }))._sum.amountCents, b.bankCents);
    assert.deepEqual((await dbB.bankTransaction.groupBy({ by: ["businessId"], _count: true })).map((g) => g.businessId), [b.id]);
    assert.equal((await dbB.category.findFirst({ where: { OR: [{ id: a.categoryId }, { id: b.categoryId }] } }))!.id, b.categoryId);

    // creates are stamped; naming another tenant is refused wherever it is written
    const made = await dbB.categoryGroup.create({ data: { name: "Mine" } as never });
    assert.equal(made.businessId, b.id);
    await dbB.categoryGroup.createMany({ data: [{ name: "Mine too" }] as never });
    const upserted = await dbB.categoryGroup.upsert({ where: { id: "nothing" }, create: { name: "Upserted" } as never, update: {} });
    assert.equal(upserted.businessId, b.id);
    assert.equal((await client.categoryGroup.findFirstOrThrow({ where: { name: "Mine too" } })).businessId, b.id);

    const before = await everything(a);
    const bBefore = await everything(b);
    for (const attempt of [
      () => dbB.rule.findMany({ where: { businessId: a.id } }),
      () => dbB.rule.findMany({ where: { OR: [{ businessId: a.id }, { id: b.ruleId }] } }),
      () => dbB.rule.count({ where: { NOT: { businessId: { not: a.id } } } }),
      () => dbB.rule.findUnique({ where: { businessId_key: { businessId: a.id, key: "test:acme" } } }),
      () => dbB.categoryGroup.create({ data: { businessId: a.id, name: "x" } }),
      () => dbB.categoryGroup.createMany({ data: [{ businessId: b.id, name: "y" }, { businessId: a.id, name: "z" }] }),
      () => dbB.categoryGroup.upsert({ where: { id: made.id }, create: { businessId: a.id, name: "x" }, update: {} }),
      () => dbB.categoryGroup.update({ where: { id: made.id }, data: { businessId: a.id } }),
      () => dbB.categoryGroup.updateMany({ data: { businessId: a.id } }),
    ]) await refused(attempt(), /names another tenant/);

    await refused(dbB.categoryGroup.update({ where: { id: made.id }, data: { business: { connect: { id: a.id } } } }), /"business" relation/);
    await refused(dbB.category.update({ where: { id: b.categoryId }, data: { group: { connect: { id: a.groupId } } } }), /"group" relation/);
    await refused(dbB.categoryGroup.create({ data: { name: "n", categories: { connect: { id: a.categoryId } } } as never }), /"categories" relation/);

    // what can't be limited to a tenant is refused, inside a transaction too. Its type already says no, so go around it.
    const anything = dbB as unknown as PrismaClient;
    await refused(anything.business.count(), /not available/);
    await refused(anything.plaidItem.findMany(), /not available/);
    await refused(anything.user.findMany(), /not available/);
    await refused(anything.membership.findMany(), /not available/);
    await refused(anything.loginToken.findMany(), /not available/);
    await refused(anything.$queryRaw`SELECT 1`, /raw SQL/);
    await refused(anything.$executeRawUnsafe(`UPDATE "Rule" SET "active" = false`), /raw SQL/);
    await refused(anything.$transaction(async (tx) => tx.$executeRaw`DELETE FROM "Rule"`), /raw SQL/);
    await refused(anything.$transaction(async (tx) => tx.business.count()), /not available/);

    // a VIEWER reads, and every write is refused
    const viewer = clientFor(b, "VIEWER");
    assert.equal(await viewer.bankTransaction.count(), 2);
    for (const attempt of [
      () => viewer.categoryGroup.create({ data: { name: "v" } as never }),
      () => viewer.categoryGroup.createMany({ data: [{ name: "v" }] as never }),
      () => viewer.categoryGroup.createManyAndReturn({ data: [{ name: "v" }] as never }),
      () => viewer.categoryGroup.update({ where: { id: made.id }, data: { name: "v" } }),
      () => viewer.categoryGroup.updateMany({ data: { name: "v" } }),
      () => viewer.categoryGroup.updateManyAndReturn({ data: { name: "v" } }),
      () => viewer.categoryGroup.upsert({ where: { id: made.id }, create: { name: "v" } as never, update: { name: "v" } }),
      () => viewer.categoryGroup.delete({ where: { id: made.id } }),
      () => viewer.categoryGroup.deleteMany(),
      () => viewer.$transaction(async (tx) => tx.categoryGroup.deleteMany()),
    ]) await refused(attempt(), /read-only/);
    assert.equal(await everything(a), before);
    assert.equal(await everything(b), bBefore, "a refused call wrote nothing");

    // ============ case 4: locking a month in A doesn't freeze B
    await lockMonth(dbA, { businessId: a.id, month: MONTH, data: { who: "a" }, inputsHash: "a" });
    assert.deepEqual([...(await storeA.lockedMonths())], [MONTH]);
    assert.deepEqual([...(await storeB.lockedMonths())], []);
    assert.equal(await dbB.monthSnapshot.count(), 0);
    assert.equal((await classifyManually(storeA, { txnId: a.txnIds[1], value: `cat:${a.categoryId}`, always: false })).ok, false);
    assert.equal((await classifyManually(storeB, { txnId: b.txnIds[1], value: `cat:${b.categoryId}`, always: false })).ok, true);
    assert.equal((await undoLast(storeB)).ok, true);
    // job locks too
    assert.equal(await claimLock(a.id, "lock-send:x", "10 minutes"), true);
    assert.equal(await claimLock(b.id, "lock-send:x", "10 minutes"), true);
    await releaseLock(b.id, "lock-send:x");
    assert.equal(await claimLock(a.id, "lock-send:x", "10 minutes"), false);

    // ============ case 1: A's ids used from B give "not found" and change nothing
    const snapshot = await client.monthSnapshot.findFirstOrThrow({ where: { businessId: a.id } });
    const aNow = await everything(a);
    const targets: [string, { findUnique(a: object): PromiseLike<unknown>; findFirst(a: object): PromiseLike<unknown>; update(a: object): PromiseLike<unknown>; updateMany(a: object): PromiseLike<{ count: number }>; delete(a: object): PromiseLike<unknown>; deleteMany(a: object): PromiseLike<{ count: number }> }, string][] = [
      ["transaction", dbB.bankTransaction as never, a.txnIds[0]],
      ["category", dbB.category as never, a.categoryId],
      ["rule", dbB.rule as never, a.ruleId],
      ["group", dbB.categoryGroup as never, a.groupId],
      ["account", dbB.bankAccount as never, a.accountId],
      ["snapshot", dbB.monthSnapshot as never, snapshot.id],
    ];
    for (const [what, model, id] of targets) {
      assert.equal(await model.findUnique({ where: { id } }), null, what);
      assert.equal(await model.findFirst({ where: { id } }), null, what);
      await notFound(model.update({ where: { id }, data: {} }));
      await notFound(model.delete({ where: { id } }));
      assert.equal((await model.updateMany({ where: { id }, data: {} })).count, 0, what);
      assert.equal((await model.deleteMany({ where: { id } })).count, 0, what);
    }
    assert.equal(await storeB.getTxn(a.txnIds[0]), null);
    assert.equal(await storeB.getRule(a.ruleId), null);
    assert.equal((await classifyManually(storeB, { txnId: a.txnIds[0], value: `cat:${b.categoryId}`, always: true })).ok, false);
    assert.equal((await classifyManually(storeB, { txnId: b.txnIds[0], value: `cat:${a.categoryId}`, always: true })).ok, false);
    assert.equal((await confirmRule(storeB, a.ruleId)).ok, false);
    assert.equal((await setRuleActive(storeB, a.ruleId, false)).ok, false);
    assert.equal((await renameCategory(as(dbB), b.id, "b", a.categoryId, "Taken")).ok, false);
    assert.equal((await renameGroup(as(dbB), b.id, "b", a.groupId, "Taken")).ok, false);
    assert.equal((await moveToGroup(as(dbB), b.id, "b", b.categoryId, a.groupId)).ok, false);
    // the second layer: the right client handed the wrong tenant's id refuses outright
    await refused(renameCategory(as(dbB), a.id, "b", a.categoryId, "Taken"), /another tenant/);
    await refused(prismaClassifyStore(as(dbB), a.id, "b").getRule(a.ruleId), /another tenant/);
    assert.equal(await everything(a), aNow);

    // ============ case 3: rules, pairing, "Always", undo and merge stay inside one tenant
    // pairing: a transfer out in A and the matching one in B are not a pair; B's own two sides are
    const itemB = await client.plaidItem.findFirstOrThrow({ where: { businessId: b.id } });
    const savings = await client.bankAccount.create({ data: { businessId: b.id, plaidItemId: itemB.id, plaidAccountId: "acct-other-2", name: "Savings", mask: "5555", type: "depository", subtype: "savings", included: true } });
    const move = (t: SeededTenant, accountId: string, id: string, cents: number, raw: string) =>
      client.bankTransaction.create({ data: { businessId: t.id, accountId, plaidTransactionId: id, date: new Date("2026-04-10T00:00:00Z"), amountCents: cents, rawDescription: raw } });
    const aOut = await move(a, a.accountId, "pair-a-out", 5000, "ONLINE BANKING TRANSFER TO CHK 5555");
    const bIn = await move(b, savings.id, "pair-b-in", -5000, "ONLINE BANKING TRANSFER FROM CHK 0000");
    const bOut2 = await move(b, b.accountId, "pair-b-out2", 7000, "ONLINE BANKING TRANSFER TO CHK 5555");
    const bIn2 = await move(b, savings.id, "pair-b-in2", -7000, "ONLINE BANKING TRANSFER FROM CHK 0000");

    const aRows = await everything(a);
    await applyRules(storeB, { all: true });
    assert.equal(await everything(a), aRows, "B's rules leave A alone");
    await applyRules(storeA, { all: true });
    const row = (id: string) => client.bankTransaction.findUniqueOrThrow({ where: { id } });
    assert.equal((await row(aOut.id)).pairId, null);
    assert.equal((await row(bIn.id)).pairId, null);
    assert.ok((await row(bOut2.id)).pairId);
    assert.equal((await row(bOut2.id)).pairId, (await row(bIn2.id)).pairId);

    // "Always do this": both tenants have the same merchant; only B gets the rule and the change
    const may = (t: SeededTenant, n: number) =>
      client.bankTransaction.create({ data: { businessId: t.id, accountId: t.accountId, plaidTransactionId: `always-${t.id}-${n}`, date: new Date(`2026-05-1${n}T00:00:00Z`), amountCents: 100 + n, rawDescription: "SOMETHING NOBODY KNOWS" } });
    await may(a, 1);
    const [b1, b2] = [await may(b, 1), await may(b, 2)];
    const aRows2 = await everything(a);
    const done = await classifyManually(storeB, { txnId: b1.id, value: `cat:${b.categoryId}`, always: true });
    assert.ok(done.ok && done.rulesSaved === 1);
    assert.equal((await row(b2.id)).categoryId, b.categoryId, "B's other row follows the new rule");
    assert.equal(await everything(a), aRows2);

    // undo: A has nothing of its own to undo, and undoing in B leaves A alone
    assert.equal(await describeUndo(storeA), null);
    assert.equal((await undoLast(storeA)).ok, false);
    assert.equal((await undoLast(storeB)).ok, true);
    assert.equal((await row(b2.id)).categoryId, null);
    assert.equal(await everything(a), aRows2);

    // merge: A's category can't be merged from B, in either direction; a merge inside B stays there
    const second = await dbB.category.findFirstOrThrow({ where: { treatment: "PNL_EXPENSE", archived: false, groupId: { not: null }, NOT: { id: b.categoryId } } });
    assert.equal((await previewMerge(as(dbB), b.id, a.categoryId, second.id)).ok, false);
    assert.equal((await mergeCategories(as(dbB), b.id, "b", b.categoryId, a.categoryId)).ok, false);
    assert.equal((await mergeCategories(as(dbB), b.id, "b", b.categoryId, second.id)).ok, true);
    assert.equal((await client.rule.findUniqueOrThrow({ where: { id: b.ruleId } })).categoryId, second.id);
    assert.equal(await everything(a), aRows2);

    // ============ case 7: badge, People, sync summary and bank status show one tenant only
    const zelle = (t: SeededTenant, name: string) => move(t, t.accountId, `zelle-${name}`, 4200, `ZELLE PAYMENT TO ${name} CONF# 123`);
    await zelle(a, "ALICE");
    await zelle(b, "BOB");
    for (const [t, tdb, mine, theirs] of [[a, dbA, "ALICE", "BOB"], [b, dbB, "BOB", "ALICE"]] as const) {
      const people = JSON.stringify(await loadPeople(as(tdb), t.id)).toUpperCase();
      assert.ok(people.includes(mine) && !people.includes(theirs), `People of ${mine}`);
      const queue = await loadTxnViews(as(tdb), t.id, { reviewOnly: true });
      const own = new Set((await client.bankTransaction.findMany({ where: { businessId: t.id } })).map((r) => r.id));
      assert.ok(queue.length && queue.every((v) => own.has(v.id)));
    }
    // the badge: a locked month in A hides A's rows from A's count and does nothing to B's
    const badge = async (t: SeededTenant, tdb: typeof dbA) => reviewBadgeCount(as(tdb), t.id);
    const [badgeA, badgeB] = [await badge(a, dbA), await badge(b, dbB)];
    await zelle(b, "CAROL");
    assert.deepEqual([await badge(a, dbA), await badge(b, dbB)], [badgeA, badgeB + 1]);

    const sync = (t: SeededTenant, headline: string) => client.auditLog.create({ data: { businessId: t.id, actor: "x", action: "sync_result", entity: "sync", payload: { headline, cloverOk: t.id === a.id } } });
    await sync(a, "from a");
    assert.equal(await getLastSyncSummary(dbB, b.id), null);
    await sync(b, "from b");
    assert.equal((await getLastSyncSummary(dbA, a.id) as unknown as { headline: string }).headline, "from a");
    assert.equal((await getLastSyncSummary(dbB, b.id) as unknown as { headline: string }).headline, "from b");
    assert.ok(await getLastCloverSyncAt(dbA, a.id));
    assert.equal(await getLastCloverSyncAt(dbB, b.id), null);
    assert.deepEqual((await dbB.auditLog.findMany({ where: { action: "sync_result" } })).map((r) => r.businessId), [b.id]);

    process.env.PLAID_ENV = "sandbox";
    process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64"); // the harness's fake tokens then read as unusable, which names the bank all the same
    await client.plaidItem.updateMany({ where: { businessId: b.id }, data: { institutionName: "B's Bank" } });
    for (const [t, name] of [[a, "Test Bank"], [b, "B's Bank"]] as const) {
      const card = await loadBankCard(systemScope(t.id, client));
      assert.deepEqual(card.kind === "banks" && card.banks.map((x) => x.institution), [name]);
    }
    assert.deepEqual((await dbA.bankAccount.findMany()).map((x) => x.id), [a.accountId]);

    // ============ the user client: by person, not by tenant
    assert.throws(() => userDb("", client));
    assert.throws(() => userDb(undefined as unknown as string, client));
    const ann = await client.user.create({ data: { email: "ann@example.test" } });
    const bea = await client.user.create({ data: { email: "bea@example.test" } });
    await client.membership.create({ data: { userId: ann.id, businessId: a.id, role: "OWNER" } });
    await client.membership.create({ data: { userId: bea.id, businessId: b.id, role: "VIEWER" } });
    await client.plaidItem.updateMany({ where: { businessId: a.id }, data: { ownerUserId: ann.id } });
    const annItem = await client.plaidItem.findFirstOrThrow({ where: { ownerUserId: ann.id } });
    assert.equal((await userDb(ann.id, client).user())!.email, "ann@example.test");
    assert.deepEqual((await userDb(ann.id, client).memberships()).map((m) => [m.business.slug, m.role]), [["shop", "OWNER"]]);
    const items = await userDb(ann.id, client).plaidItems("sandbox");
    assert.deepEqual(items.map((i) => i.id), [annItem.id]);
    assert.ok(!("accessTokenEnc" in items[0]), "the token is not handed out");
    assert.deepEqual(await userDb(bea.id, client).plaidItems(), [], "B's item has no recorded owner, so it is nobody's");
    assert.equal(await userDb(bea.id, client).plaidItem(annItem.id), null);

    // ============ case 2: the database refuses a row that points at another tenant's row
    await tenantMatching(client, a, b, [dbA, dbB]);

    // ============ removing a bank connection takes its history with it, children first
    {
      const { removeItemWithHistory } = await import("../src/lib/system/remove-item");
      const { userBanks } = await import("../src/lib/system/user-banks");
      const owner = await client.user.create({ data: { email: "gone@example.test" } });
      const mine = userBanks(owner.id, client);
      const newItem = { plaidItemId: "gone-item", environment: "sandbox", accessTokenEnc: "x", institutionId: "ins_gone", institutionName: "Gone Bank" };
      const item = await mine.createWithAccounts(newItem, [{ plaidAccountId: "gone-acct", name: "Gone", mask: "1", type: "depository", subtype: null }]);
      const account = await client.bankAccount.findFirstOrThrow({ where: { plaidItemId: item.id } });
      assert.equal(account.businessId, null, "a new account is unassigned");
      await client.bankAccount.update({ where: { id: account.id }, data: { businessId: b.id } });
      const at = new Date("2026-06-12T00:00:00Z");
      const txn = await client.bankTransaction.create({ data: { businessId: b.id, accountId: account.id, plaidTransactionId: "gone-txn", date: at, amountCents: 1, rawDescription: "GONE" } });
      await client.settlement.create({ data: { businessId: b.id, bankTransactionId: txn.id, periodStart: at, periodEnd: at, depositCents: 1, cloverGrossCents: 1, impliedFeeCents: 0, matchStatus: "MATCHED" } });
      const counts = async () => [await client.plaidItem.count(), await client.bankAccount.count(), await client.bankTransaction.count(), await client.settlement.count()];
      const before = await counts();

      // a tenant with no account on the login cannot see it; someone else's login is nobody's
      assert.equal(await systemScope(a.id, client).banks.find(item.id), null);
      assert.ok(await systemScope(b.id, client).banks.find(item.id));
      assert.equal(await userBanks(bea.id, client).find(item.id), null);
      assert.deepEqual(await counts(), before);
      await removeItemWithHistory(item.id, client);
      assert.deepEqual(await counts(), before.map((n) => n - 1));
    }
  } finally {
    await h.close();
  }
  console.log("ok  tenant client: schema coverage, refusals, cases 1, 2, 3, 4, 7, user client (case 5: test:access, case 6: test:banks, case 8: test:crons)");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
