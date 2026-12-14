// Accounts own their tenant (multi-tenancy steps 15-16), against a throwaway database built from the real migrations:
// one bank login split across two tenants (case 6: add, modify, remove, pending to posted), unassigned accounts, moving an
// account between tenants, second logins, and the database's own refusals. Plaid's answers are faked; nothing is sent anywhere.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PlaidApi } from "plaid";
import type { PrismaClient } from "../src/generated/prisma/client";
import { MONTH, tenantHarness } from "./lib/tenant-harness";

type Txn = { transaction_id: string; account_id: string; amount: number; date: string; name: string; original_description: string; pending: boolean; pending_transaction_id?: string };
let page: { added: Txn[]; modified: Txn[]; removed: { transaction_id: string }[] } = { added: [], modified: [], removed: [] };
const answer = async (data: unknown) => ({ data }) as never;
Object.assign(PlaidApi.prototype, {
  itemGet: () => answer({ item: { institution_id: "ins_test", error: null, consent_expiration_time: null } }),
  accountsGet: () => answer({ item: { institution_id: "ins_test" }, accounts: [] }),
  transactionsSync: () => answer({ ...page, next_cursor: `cursor-${Math.random()}`, has_more: false }),
});

/** PGlite drops the connection after a database error: wait for a working one again. */
async function refusedByDb(client: PrismaClient, p: PromiseLike<unknown>, what: string, match: RegExp) {
  await assert.rejects(async () => await p, (e: unknown) => match.test(String((e as Error).message)), what);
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

async function main() {
  Object.assign(process.env, { ENCRYPTION_KEY: randomBytes(32).toString("base64"), PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "test", PLAID_SECRET: "test" });
  for (const k of Object.keys(process.env)) if (/^(CLOVER_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL)/.test(k)) delete process.env[k];

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const { encrypt } = await import("../src/lib/crypto");
  const { syncPlaidItem } = await import("../src/lib/plaid/sync");
  const { systemScope } = await import("../src/lib/system/scope");
  const { userBanks } = await import("../src/lib/system/user-banks");
  const { planMove, moveAccount } = await import("../src/lib/system/move-account");
  const { lockMonth } = await import("../src/lib/snapshots");

  try {
    // ---- one person, owner of the shop's bank login, OWNER of both tenants; a stranger who is nothing to either
    const ann = await client.user.create({ data: { email: "ann@example.test" } });
    const stranger = await client.user.create({ data: { email: "stranger@example.test" } });
    const adminOnly = await client.user.create({ data: { email: "viewer@example.test" } });
    await client.membership.create({ data: { userId: ann.id, businessId: shop.id, role: "OWNER" } });
    await client.membership.create({ data: { userId: ann.id, businessId: other.id, role: "ADMIN" } });
    await client.membership.create({ data: { userId: adminOnly.id, businessId: other.id, role: "VIEWER" } });
    const item = await client.plaidItem.findFirstOrThrow({ where: { accounts: { some: { id: shop.accountId } } } });
    await client.plaidItem.update({ where: { id: item.id }, data: { ownerUserId: ann.id, accessTokenEnc: encrypt("access-shop") } });
    const mine = userBanks(ann.id, client);
    const shopScope = systemScope(shop.id, client);
    const otherScope = systemScope(other.id, client);

    // existing accounts stay where they are; a new account on the login arrives unassigned
    assert.equal((await client.bankAccount.findUniqueOrThrow({ where: { id: shop.accountId } })).businessId, shop.id);
    const split = await mine.addAccount(item.id, { plaidAccountId: "acct-split", name: "Split savings", mask: "2222", type: "depository", subtype: "savings", included: true });
    const floating = await mine.addAccount(item.id, { plaidAccountId: "acct-float", name: "Floating", mask: "3333", type: "depository", subtype: "checking", included: true });
    assert.equal(split.businessId, null);
    assert.equal(floating.businessId, null);
    // ...and a person who is not the owner can neither list nor touch it
    assert.deepEqual(await userBanks(stranger.id, client).list(), []);
    assert.equal(await userBanks(stranger.id, client).find(item.id), null);
    await assert.rejects(userBanks(stranger.id, client).addAccount(item.id, { plaidAccountId: "x", name: "x", mask: null, type: null, subtype: null }));
    assert.deepEqual(await planMove(stranger.id, split.id, other.id, client), { ok: false, reason: "That account was not found." });

    // ---- assignment: only to a tenant the person owns or administers
    assert.deepEqual(await planMove(ann.id, split.id, null, client), { ok: false, reason: "That account is already there." });
    const to = await moveAccount({ userId: ann.id, actor: "ann@example.test", accountId: split.id, toBusinessId: other.id, expectManual: 0 }, client);
    assert.deepEqual(to, { ok: true, rows: 0, manual: 0, rulesFailed: [] });
    assert.equal((await client.bankAccount.findUniqueOrThrow({ where: { id: split.id } })).businessId, other.id);
    assert.equal(await client.auditLog.count({ where: { businessId: other.id, action: "bankAccount.move" } }), 1);

    // ---- case 6: one login, two tenants (and one account nobody has): add, modify, remove, pending to posted
    const ids = { shop: "acct-shop", split: "acct-split", float: "acct-float" };
    const txn = (id: string, account: string, amount: number, extra: Partial<Txn> = {}): Txn => ({ transaction_id: id, account_id: account, amount, date: `${MONTH}-20`, name: "ACME SUPPLY CO", original_description: "ACME SUPPLY CO", pending: false, ...extra });
    const sync = async () => {
      const r = await syncPlaidItem({ banks: mine }, item.id);
      assert.equal(r.outcome, "synced");
      return r.outcome === "synced" ? r : (undefined as never);
    };
    // the seeded shop rows are on the shop's account; the plaid id of the seeded account is acct-shop
    ids.shop = (await client.bankAccount.findUniqueOrThrow({ where: { id: shop.accountId } })).plaidAccountId!;
    page = {
      added: [txn("s-add", ids.shop, 5), txn("o-add", ids.split, 7), txn("f-add", ids.float, 9), txn("o-pend", ids.split, 11, { pending: true, date: `${MONTH}-21` })],
      modified: [txn("txn-shop-0", ids.shop, 99)],
      removed: [{ transaction_id: "txn-shop-1" }],
    };
    const first = await sync();
    assert.deepEqual(Object.keys(first.tenants).sort(), [other.id, shop.id].sort(), "counts per tenant (the unassigned account's rows count for nobody)");
    assert.deepEqual([first.tenants[shop.id].created, first.tenants[shop.id].updated, first.tenants[shop.id].removed], [1, 1, 1]);
    assert.equal(first.tenants[other.id].created, 2);
    const byId = async (id: string) => client.bankTransaction.findUniqueOrThrow({ where: { plaidTransactionId: id } });
    assert.equal((await byId("s-add")).businessId, shop.id);
    assert.equal((await byId("o-add")).businessId, other.id);
    assert.equal((await byId("f-add")).businessId, null, "an unassigned account's row is stored, so the cursor never skips it");
    // rules ran per tenant: the shop's rule filed the shop's row, the other's rule the other's; nothing touched the unassigned row
    assert.equal((await byId("s-add")).categoryId, shop.categoryId);
    assert.equal((await byId("o-add")).categoryId, other.categoryId);
    const unassigned = await byId("f-add");
    assert.deepEqual([unassigned.categoryId, unassigned.ruleId, unassigned.pairId, unassigned.isLate, unassigned.kind], [null, null, null, false, null]);
    assert.equal((await byId("txn-shop-0")).amountCents, 9900);
    assert.ok((await byId("txn-shop-1")).removedAt, "removed rows are marked, not deleted");
    assert.equal((await client.plaidItem.findUniqueOrThrow({ where: { id: item.id } })).cursor?.startsWith("cursor-"), true, "one cursor for the whole login");

    // pending becomes posted on the other's account: one row remains (the posted one), still the other's
    page = { added: [txn("o-post", ids.split, 11, { date: `${MONTH}-22`, pending_transaction_id: "o-pend" })], modified: [], removed: [{ transaction_id: "o-pend" }] };
    await sync();
    const pend = await byId("o-pend");
    assert.ok(pend.removedAt || pend.supersededAt, "the pending row is replaced");
    assert.equal(pend.businessId, other.id);
    assert.equal((await byId("o-post")).businessId, other.id);

    // a removal that names another tenant's row, from this login, reaches only this login's own rows
    const otherSeeded = await client.bankTransaction.findFirstOrThrow({ where: { businessId: other.id, plaidTransactionId: "txn-other-0" } });
    page = { added: [], modified: [], removed: [{ transaction_id: "txn-other-0" }] };
    await sync();
    assert.equal((await client.bankTransaction.findUniqueOrThrow({ where: { id: otherSeeded.id } })).removedAt, null, "another login's row is not this login's to remove");

    // ---- isolation: each tenant sees its own accounts and rows
    assert.deepEqual((await shopScope.banks.listWithAccounts("sandbox")).flatMap((i) => i.accounts.map((a) => a.id)).sort(), [shop.accountId].sort());
    assert.deepEqual((await otherScope.banks.listWithAccounts("sandbox")).flatMap((i) => i.accounts.map((a) => a.id)).sort(), [other.accountId, split.id].sort());
    assert.ok((await shopScope.db.bankTransaction.findMany()).every((t) => t.accountId === shop.accountId));
    assert.equal((await otherScope.db.bankTransaction.findMany()).some((t) => t.plaidTransactionId === "f-add"), false);
    // a tenant with no account on a login cannot reach it; once it has one, it can see the login but only its own accounts
    assert.equal(await systemScope(other.id, client).banks.find(item.id).then((i) => !!i), true);

    // ---- moving: a locked month in either tenant refuses; the confirmation count must match; rows arrive blank and are re-ruled
    const manualRow = await byId("o-add");
    await client.bankTransaction.update({ where: { id: manualRow.id }, data: { categorySource: "MANUAL" } });
    const planned = await planMove(ann.id, split.id, shop.id, client);
    assert.ok(planned.ok);
    assert.equal(planned.ok && planned.manual, 1);
    assert.equal(planned.ok && planned.rows, (await client.bankTransaction.count({ where: { accountId: split.id } })));
    assert.equal((await moveAccount({ userId: ann.id, actor: "ann@example.test", accountId: split.id, toBusinessId: shop.id, expectManual: 0 }, client)).ok, false, "a stale count is asked again");
    await lockMonth(otherScope.db, { businessId: other.id, month: MONTH, data: { who: "other" }, inputsHash: "o" });
    const lockedSource = await planMove(ann.id, split.id, shop.id, client);
    assert.equal(!lockedSource.ok && /locked for Other LLC/.test(lockedSource.reason), true, "the month is locked in the source");
    await lockMonth(shopScope.db, { businessId: shop.id, month: MONTH, data: { who: "shop" }, inputsHash: "s" });
    const lockedTarget = await planMove(ann.id, floating.id, shop.id, client);
    assert.equal(!lockedTarget.ok && /locked for Test Shop/.test(lockedTarget.reason), true, "the month is locked in the target");
    assert.equal((await client.bankAccount.findUniqueOrThrow({ where: { id: split.id } })).businessId, other.id, "a refused move changes nothing");
    assert.equal((await byId("o-add")).businessId, other.id);

    // a person who is not the login's owner finds no such account, whatever their role elsewhere
    assert.deepEqual(await planMove(adminOnly.id, floating.id, other.id, client), { ok: false, reason: "That account was not found." });

    // ---- a move that goes through: an account with rows in an unlocked month, one categorized by hand
    const mover = await mine.addAccount(item.id, { plaidAccountId: "acct-mover", name: "Mover", mask: "4444", type: "depository", subtype: "checking", included: true });
    await client.bankAccount.update({ where: { id: mover.id }, data: { businessId: other.id } });
    const feb = (n: number) => new Date(`2026-02-1${n}T00:00:00Z`);
    const mk = (n: number, raw: string, extra: object = {}) => client.bankTransaction.create({ data: { businessId: other.id, accountId: mover.id, plaidTransactionId: `mv-${n}`, date: feb(n), amountCents: 100 + n, rawDescription: raw, ...extra } });
    const handMade = await mk(1, "SOMETHING NOBODY KNOWS", { categoryId: other.categoryId, categorySource: "MANUAL", kind: "EXPENSE" });
    const ruled = await mk(2, "ACME SUPPLY CO", { categoryId: other.categoryId, categorySource: "RULE", ruleId: other.ruleId, kind: "EXPENSE" });
    await client.settlement.create({ data: { businessId: other.id, bankTransactionId: ruled.id, periodStart: feb(2), periodEnd: feb(2), depositCents: 1, cloverGrossCents: 1, impliedFeeCents: 0, matchStatus: "MATCHED" } });
    const plan = await planMove(ann.id, mover.id, shop.id, client);
    assert.deepEqual(plan.ok && [plan.rows, plan.manual, plan.settlements], [2, 1, 1]);
    const moved = await moveAccount({ userId: ann.id, actor: "ann@example.test", accountId: mover.id, toBusinessId: shop.id, expectManual: 1 }, client);
    assert.deepEqual(moved, { ok: true, rows: 2, manual: 1, rulesFailed: [] });
    const after = async (id: string) => client.bankTransaction.findUniqueOrThrow({ where: { id } });
    assert.deepEqual([(await after(handMade.id)).businessId, (await after(ruled.id)).businessId], [shop.id, shop.id]);
    assert.deepEqual([(await after(handMade.id)).categoryId, (await after(handMade.id)).categorySource], [null, "NONE"], "the hand-made category is lost");
    assert.equal((await after(ruled.id)).categoryId, shop.categoryId, "the target's own rule categorized it");
    assert.equal((await after(ruled.id)).ruleId, shop.ruleId);
    assert.equal(await client.settlement.count({ where: { bankTransactionId: ruled.id } }), 0);
    assert.equal(await client.auditLog.count({ where: { action: "bankAccount.move", entityId: mover.id } }), 2, "audited in the tenant it left and the tenant it joined");
    // the other tenant no longer has any of it
    assert.equal(await client.bankTransaction.count({ where: { businessId: other.id, accountId: mover.id } }), 0);
    // back to nobody: rows stay, blank
    assert.equal((await moveAccount({ userId: ann.id, actor: "ann@example.test", accountId: mover.id, toBusinessId: null, expectManual: 0 }, client)).ok, true);
    assert.deepEqual((await after(ruled.id)).categoryId, null);
    assert.equal((await after(ruled.id)).businessId, null);
    assert.equal(await client.bankTransaction.count({ where: { businessId: null, accountId: mover.id } }), 2);

    // ---- statement-only accounts: no bank login; owned by a person, moved like any account, invisible to anyone else
    const savings = await client.bankAccount.create({ data: { businessId: other.id, ownerUserId: ann.id, institutionName: "Bank of America", name: "Old savings", mask: "5555", type: "depository", subtype: "savings", included: true } });
    const statement = await client.statementDocument.create({ data: { businessId: other.id, accountId: savings.id, format: "boa-checking", parserVersion: 1, last4: "5555", periodStart: new Date("2026-01-01T00:00:00Z"), periodEnd: new Date("2026-01-31T00:00:00Z"), openingCents: 0, closingCents: 0, tieOut: {}, sha256: "savings-jan", byteSize: 1, pageCount: 1, status: "IMPORTED" } });
    const line = async (n: number) => {
      const date = new Date(`2026-01-1${n}T00:00:00Z`);
      await client.statementLine.create({ data: { id: `line-${n}`, businessId: other.id, documentId: statement.id, lineNo: n, page: 1, section: "withdrawals", date, description: "ACME SUPPLY CO", amountCents: 500 + n, disposition: "IMPORTED" } });
      return client.bankTransaction.create({ data: { businessId: other.id, accountId: savings.id, source: "STATEMENT", statementLineId: `line-${n}`, date, amountCents: 500 + n, rawDescription: "ACME SUPPLY CO" } });
    };
    const first1 = await line(1);
    await line(2); // two statement rows have no Plaid id: that is not a duplicate
    assert.deepEqual((await mine.statementAccounts()).map((a) => [a.id, a.business?.id]), [[savings.id, other.id]]);
    assert.deepEqual(await userBanks(stranger.id, client).statementAccounts(), []);
    assert.deepEqual(await planMove(stranger.id, savings.id, shop.id, client), { ok: false, reason: "That account was not found." });
    await assert.rejects(planMove("", savings.id, shop.id, client), /needs a userId/);
    const savingsPlan = await planMove(ann.id, savings.id, shop.id, client);
    assert.deepEqual(savingsPlan.ok && [savingsPlan.itemId, savingsPlan.rows], [null, 2]);
    // January is locked for neither (only MONTH is): it moves, under its own lock, and the target's rules file it
    assert.deepEqual(await moveAccount({ userId: ann.id, actor: "ann@example.test", accountId: savings.id, toBusinessId: shop.id, expectManual: 0 }, client), { ok: true, rows: 2, manual: 0, rulesFailed: [] });
    const arrived = await client.bankTransaction.findUniqueOrThrow({ where: { id: first1.id } });
    assert.deepEqual([arrived.businessId, arrived.categoryId, arrived.source], [shop.id, shop.categoryId, "STATEMENT"]);
    assert.equal((await client.statementDocument.findUniqueOrThrow({ where: { id: statement.id } })).businessId, shop.id, "the statement goes with its account");
    assert.equal(await client.statementLine.count({ where: { documentId: statement.id, businessId: shop.id } }), 2, "and so do its lines");
    // to nobody and back: the statement and its lines have no tenant while the account has none
    const whose = async () => [(await client.statementDocument.findUniqueOrThrow({ where: { id: statement.id } })).businessId, await client.statementLine.count({ where: { documentId: statement.id, businessId: null } })];
    assert.equal((await moveAccount({ userId: ann.id, actor: "ann@example.test", accountId: savings.id, toBusinessId: null, expectManual: 0 }, client)).ok, true);
    assert.deepEqual(await whose(), [null, 2]);
    assert.equal((await moveAccount({ userId: ann.id, actor: "ann@example.test", accountId: savings.id, toBusinessId: shop.id, expectManual: 0 }, client)).ok, true);
    assert.deepEqual(await whose(), [shop.id, 0]);
    assert.ok(await client.appLock.findUnique({ where: { key: `bank-account:${savings.id}` } }));
    // the screens name the bank from the account itself
    const { loadTxnViews, loadAccounts } = await import("../src/lib/review/queries");
    const views = await loadTxnViews(shopScope.db, shop.id, { month: "2026-01" });
    assert.deepEqual([...new Set(views.map((v) => v.account))], ["Bank of America ••5555"]);
    assert.ok((await loadAccounts(shopScope.db, shop.id)).some((a) => a.label === "Bank of America ••5555"));
    // a tenant with only this account has no bank login to see
    assert.equal((await shopScope.banks.listWithAccounts("sandbox")).some((i) => i.accounts.some((a) => a.id === savings.id)), false);

    // ---- the database's own refusals (last: each one costs the connection)
    const shape = { businessId: null, name: "Bad", type: "depository" };
    await refusedByDb(client, client.bankAccount.create({ data: shape }), "an account with neither a login nor an owner", /plaid_or_statement|violates check/);
    await refusedByDb(client, client.bankAccount.create({ data: { ...shape, ownerUserId: ann.id } }), "a statement account with no bank name", /plaid_or_statement|violates check/);
    await refusedByDb(client, client.bankAccount.create({ data: { ...shape, plaidItemId: item.id, plaidAccountId: "acct-mixed", ownerUserId: ann.id } }), "a Plaid account with an owner of its own", /plaid_or_statement|violates check/);
    await refusedByDb(client, client.bankAccount.create({ data: { ...shape, plaidItemId: item.id } }), "a login without a Plaid id", /plaid_or_statement|violates check/);
    const row = { businessId: shop.id, accountId: savings.id, date: new Date(`2026-01-02T00:00:00Z`), amountCents: 1, rawDescription: "X" };
    await refusedByDb(client, client.bankTransaction.create({ data: row }), "a Plaid row with no Plaid id", /source_identity|violates check/);
    await refusedByDb(client, client.bankTransaction.create({ data: { ...row, source: "STATEMENT" } }), "a statement row with no line", /source_identity|violates check/);
    await refusedByDb(client, client.bankTransaction.create({ data: { ...row, source: "STATEMENT", statementLineId: "line-x", plaidTransactionId: "bad-both" } }), "a row with both identities", /source_identity|violates check/);
    await refusedByDb(client, client.bankTransaction.create({ data: { ...row, source: "STATEMENT", statementLineId: "line-x", pending: true } }), "a pending statement row", /source_identity|violates check/);
    await refusedByDb(client, client.bankTransaction.create({ data: { ...row, source: "STATEMENT", statementLineId: "line-1" } }), "one statement line twice", /statementLineId|Unique/i);
    const acct = await client.bankAccount.findUniqueOrThrow({ where: { id: floating.id } });
    await refusedByDb(client, client.bankTransaction.create({ data: { businessId: null, accountId: acct.id, plaidTransactionId: "bad-1", date: new Date(`${MONTH}-02T00:00:00Z`), amountCents: 1, rawDescription: "X", categoryId: other.categoryId } }), "an unassigned row with a category", /unassigned_is_blank|violates check/);
    await refusedByDb(client, client.bankTransaction.create({ data: { businessId: shop.id, accountId: acct.id, plaidTransactionId: "bad-2", date: new Date(`${MONTH}-02T00:00:00Z`), amountCents: 1, rawDescription: "X" } }), "a row in a tenant other than its account's", /follows its account|account/);
    await refusedByDb(client, client.bankTransaction.create({ data: { businessId: null, accountId: shop.accountId, plaidTransactionId: "bad-3", date: new Date(`${MONTH}-02T00:00:00Z`), amountCents: 1, rawDescription: "X" } }), "an unassigned row on an assigned account", /follows its account|account/);
    const gone = await client.bankTransaction.count({ where: { plaidTransactionId: { in: ["bad-1", "bad-2", "bad-3"] } } });
    assert.equal(gone, 0);
  } finally {
    await h.close();
  }
  console.log("ok  banks: accounts own their tenant, one login split across tenants, moves, isolation, the database's refusals");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
