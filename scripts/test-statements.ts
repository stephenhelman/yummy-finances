// Uploaded statements end to end, against a throwaway database built from the real migrations and invented PDFs: upload,
// preview, import, delete, overlap with a bank connection, locked months, what a sync does afterwards, connecting an account
// that had only statements, coverage, roles and tenant isolation. File storage is a map; Plaid is faked.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Module from "node:module";
import { PlaidApi } from "plaid";
import { matchRows } from "../src/lib/statements/match";
import { gaps, monthCover } from "../src/lib/statements/coverage";
import { planImport } from "../src/lib/statements/plan";
import { SESSION_COOKIE, createSessionToken } from "../src/lib/session";
import type { FileStore } from "../src/lib/statements/blob";
import { buildBoa, toPdf, FEBRUARY, JANUARY } from "./fixtures/boa";
import { buildChaseChecking, CHECKING_DEC } from "./fixtures/chase-checking";
import { tenantHarness } from "./lib/tenant-harness";

let cookie: string | undefined;
const jar = { get: (name: string) => (name === SESSION_COOKIE && cookie ? { name, value: cookie } : undefined), set: () => {}, delete: () => {} };
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => (request === "next/headers" ? { cookies: async () => jar } : request === "next/cache" ? { revalidatePath: () => {} } : load(request, ...rest));

type Txn = { transaction_id: string; account_id: string; amount: number; date: string; authorized_date?: string; name: string; original_description: string; pending: boolean };
let page: { added: Txn[]; modified: Txn[]; removed: { transaction_id: string }[] } = { added: [], modified: [], removed: [] };
const answer = async (data: unknown) => ({ data }) as never;
Object.assign(PlaidApi.prototype, {
  itemGet: () => answer({ item: { institution_id: "ins_boa", error: null, consent_expiration_time: null } }),
  accountsGet: () => answer({ item: { institution_id: "ins_boa" }, accounts: [] }),
  transactionsSync: () => answer({ ...page, next_cursor: `cursor-${Math.random()}`, has_more: false }),
});

const files = new Map<string, Uint8Array>();
const store: FileStore = {
  put: async (k, b) => void files.set(k, new Uint8Array(b)),
  get: async (k) => files.get(k) ?? null,
  delete: async (k) => void files.delete(k),
};

/** PGlite drops the connection after a database error: wait for a working one again. */
async function refusedByDb(ping: () => Promise<unknown>, p: PromiseLike<unknown>, match: RegExp) {
  await assert.rejects(async () => await p, (e: unknown) => match.test(String((e as Error).message)));
  for (let i = 0; i < 5; i++) {
    try {
      await ping();
      return;
    } catch {
      /* the dropped connection */
    }
  }
}

function pure() {
  const plaid = [{ id: "p1", date: "2025-03-10", authorizedDate: "2025-03-07", amountCents: 500 }, { id: "p2", date: "2025-03-10", authorizedDate: null, amountCents: 500 }];
  const lines = [{ id: "a", date: "2025-03-07", amountCents: 500 }, { id: "b", date: "2025-03-11", amountCents: 500 }, { id: "c", date: "2025-03-11", amountCents: 500 }, { id: "d", date: "2025-03-01", amountCents: 500 }, { id: "e", date: "2025-03-07", amountCents: 501 }];
  assert.deepEqual([...matchRows(lines, plaid)].sort(), [["a", "p1"], ["b", "p2"]], "authorized date first, one to one, same amount");
  assert.equal(matchRows([{ id: "x", date: "2025-03-16", amountCents: 500 }], plaid).size, 0, "six days is too far");
  // a card purchase posted late: its own date is compared with the authorized date, its posting date with a posted date
  const late = { id: "y", date: "2025-03-14", txnDate: "2025-03-07", amountCents: 500 };
  assert.deepEqual([...matchRows([late], [plaid[0]])], [["y", "p1"]]);
  assert.deepEqual([...matchRows([late], [plaid[1]])], [["y", "p2"]]);

  assert.equal(monthCover([{ from: "2025-03-01", to: "2025-03-15" }, { from: "2025-03-16", to: "2025-04-02" }], "2025-03"), "full");
  assert.equal(monthCover([{ from: "2025-03-02", to: "2025-03-31" }], "2025-03"), "partial");
  assert.equal(monthCover([{ from: "2025-03-01", to: "2025-03-09" }, { from: "2025-03-11", to: "2025-03-31" }], "2025-03"), "partial", "a missing day");
  assert.equal(monthCover([], "2025-03"), "none");
  const account = { plaidFrom: "2025-03-20", plaidTo: "2025-05-10", statements: [] };
  assert.deepEqual(gaps([account], ["2025-02", "2025-03", "2025-04", "2025-05", "2025-06"], "2025-05-10").map((g) => [g.month, g.accounts[0].cover]), [["2025-02", "none"], ["2025-03", "partial"]]);
  console.log("ok  matching and coverage");
}

async function main() {
  pure();
  Object.assign(process.env, { AUTH_SECRET: "a".repeat(40), ENCRYPTION_KEY: randomBytes(32).toString("base64"), PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "test", PLAID_SECRET: "test" });
  for (const k of Object.keys(process.env)) if (/^(CLOVER_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL|BLOB_)/.test(k)) delete process.env[k];

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const ping = () => client.business.count();
  const { encrypt } = await import("../src/lib/crypto");
  const { systemScope, tenantScope } = await import("../src/lib/system/scope");
  const { userBanks } = await import("../src/lib/system/user-banks");
  const service = await import("../src/lib/statements/service");
  const { moveAccount } = await import("../src/lib/system/move-account");
  const { syncPlaidItem } = await import("../src/lib/plaid/sync");
  const { loadGaps } = await import("../src/lib/statements/coverage-load");
  const { buildLiveReport: loadRevenue } = await import("../src/lib/report/load");
  const scope = systemScope(shop.id);
  const theirs = systemScope(other.id);
  const TZ = "America/Denver";
  const actor = "owner@example.test";

  try {
    const person = async (email: string, role: "OWNER" | "VIEWER") => {
      const u = await client.user.create({ data: { email } });
      for (const t of [shop, other]) await client.membership.create({ data: { userId: u.id, businessId: t.id, role } });
      return u;
    };
    const owner = await person(actor, "OWNER");
    await person("viewer@example.test", "VIEWER");
    const banks = userBanks(owner.id);
    const newAccount = (businessId: string, mask: string, type: "depository" | "credit" = "depository") =>
      banks.createStatementAccount(actor, { businessId, institutionName: "Bank of America", name: `Statements ${mask}`, mask, type, subtype: type === "credit" ? "credit card" : "checking" });
    const uploadAll = (accountId: string, bytes: Uint8Array, s = scope) => service.uploadStatement(s, { accountId, bytes, userId: owner.id, actor }, store);
    const upload = async (accountId: string, bytes: Uint8Array, s = scope) => (await uploadAll(accountId, bytes, s)).documents[0];
    const importIt = (documentId: string, confirmed = {}, s = scope) => service.importStatement(s, TZ, { documentId, actor, confirmed });
    const rowsOf = (documentId: string) => client.bankTransaction.findMany({ where: { statementLine: { documentId } }, orderBy: [{ date: "asc" }, { amountCents: "asc" }] });
    const codes = async (documentId: string) => (await service.loadPreview(scope, TZ, documentId))!.plan!.blocks.map((b) => b.code);

    // ---- upload: this tenant's accounts, PDFs only, small ones
    const account = await newAccount(shop.id, "2222");
    await assert.rejects(newAccount(shop.id, "2222"), /already has an account/);
    const jan = buildBoa(JANUARY);
    await assert.rejects(upload(shop.accountId.replace(/.$/, "x"), jan), /accounts/);
    await assert.rejects(upload(account.id, jan, theirs), /accounts/, "another tenant's account");
    await assert.rejects(upload(account.id, new TextEncoder().encode("GIF89a")), /not a PDF/);
    await assert.rejects(upload(account.id, new Uint8Array(service.MAX_BYTES + 1)), /4 MB/);
    await assert.rejects(upload(account.id, toPdf(Array.from({ length: 61 }, () => []))), /61 pages/);
    await assert.rejects(upload(account.id, toPdf([[{ x: 36, y: 700, text: "Some other bank" }]])), /format/);
    assert.equal(files.size, 0, "nothing refused was stored");
    const first = await upload(account.id, jan);
    assert.deepEqual([first.existing, (await upload(account.id, jan)).id, files.size], [false, first.id, 1], "the same file again is the same preview");
    assert.ok([...files.keys()].every((k) => !/2222|shop/.test(k)), "a key says nothing");
    console.log("ok  upload: this tenant's accounts, PDFs within the limits, stored once");

    // ---- preview and import
    const preview = (await service.loadPreview(scope, TZ, first.id))!;
    assert.deepEqual([preview.plan!.newRows.count, preview.plan!.overlap, preview.plan!.blocks], [16, null, []]);
    assert.equal(await client.bankTransaction.count({ where: { accountId: account.id } }), 0, "a preview imports nothing");
    const done = await importIt(first.id);
    assert.ok(done.ok && done.imported === 16 && !done.rulesFailed, JSON.stringify(done));
    const imported = await rowsOf(first.id);
    assert.equal(imported.length, 16);
    assert.ok(imported.every((r) => r.source === "STATEMENT" && r.businessId === shop.id && r.normalizedMerchant && r.plaidTransactionId === null), "rows went through the rules");
    assert.equal(imported.reduce((n, r) => n + r.amountCents, 0), JANUARY.openingCents - preview.doc.closingCents);
    console.log("ok  import: one row per line, sorted by the rules");

    // ---- a POS tenant's revenue never comes from a statement
    const business = await client.business.findUniqueOrThrow({ where: { id: shop.id } });
    assert.equal((await loadRevenue(scope.db, business, "2023-01")).revenue.grossRevenueCents, 0);

    // ---- double import
    assert.equal((await importIt(first.id)).ok, false);
    await assert.rejects(upload(account.id, jan), /already been imported/);
    const again = await upload(account.id, buildBoa(JANUARY, 100)); // the same statement as a different file
    assert.deepEqual(await codes(again.id), ["period"]);
    assert.equal((await importIt(again.id)).ok, false);
    const stored = await client.statementDocument.findUniqueOrThrow({ where: { id: first.id } });
    await refusedByDb(ping, client.statementDocument.update({ where: { id: again.id }, data: { status: "IMPORTED" } }), /unique/i);
    await refusedByDb(ping, client.statementLine.create({ data: { businessId: shop.id, documentId: first.id, lineNo: 1, page: 1, section: "fees", date: new Date("2023-01-01"), description: "x", amountCents: 1 } }), /unique/i);
    assert.equal(stored.periodStart.toISOString().slice(0, 10), "2023-01-01");
    console.log("ok  double import refused: same file, same period, and by the database");

    // ---- roles
    const viewer = tenantScope({ businessId: shop.id, role: "VIEWER" });
    for (const attempt of [
      () => service.uploadAccounts(viewer), () => service.listStatements(viewer), () => upload(account.id, jan, viewer), () => service.loadPreview(viewer, TZ, first.id),
      () => importIt(again.id, {}, viewer), () => service.readOriginal(viewer, first.id, store),
      () => service.deleteOriginal(viewer, { documentId: first.id, actor }, store), () => service.deleteStatement(viewer, { documentId: first.id, actor, expectManual: 0 }, store),
    ]) await assert.rejects(attempt, /owner or admin/);
    const fileRoute = await import("../src/app/api/t/[slug]/statements/[id]/file/route");
    const uploadRoute = await import("../src/app/api/t/[slug]/statements/route");
    const get = (slug: string, id: string) => fileRoute.GET(new Request("http://x.test/file"), { params: Promise.resolve({ slug, id }) });
    const post = () => uploadRoute.POST(new Request("http://x.test/api", { method: "POST", headers: { origin: "http://x.test", host: "x.test" }, body: new FormData() }), { params: Promise.resolve({ slug: "shop" }) });
    cookie = await createSessionToken("viewer@example.test");
    assert.equal((await get("shop", first.id)).status, 403);
    assert.equal((await post()).status, 403);
    cookie = await createSessionToken(actor);
    const download = await get("shop", first.id);
    // no token in this test: the route gets as far as storage and says so
    assert.deepEqual([download.status, download.headers.get("cache-control")], [500, "private, no-store"]);
    assert.equal((await get("other-llc", first.id)).status, 404, "another tenant's document");
    assert.deepEqual((await service.readOriginal(scope, first.id, store))!.bytes.length, jan.length);
    console.log("ok  VIEWER is refused everything; downloads are not cached");

    // ---- tenant isolation
    assert.equal(await service.loadPreview(theirs, TZ, first.id), null);
    assert.equal(await service.readOriginal(theirs, first.id, store), null);
    await assert.rejects(importIt(again.id, {}, theirs), /not found/);
    await assert.rejects(service.deleteStatement(theirs, { documentId: first.id, actor, expectManual: 0 }, store), /not found/);
    assert.deepEqual([await theirs.db.statementDocument.count(), await theirs.db.statementLine.count(), await service.listStatements(theirs)], [0, 0, []]);
    assert.equal((await theirs.db.statementDocument.updateMany({ where: { id: first.id }, data: { blobKey: null } })).count, 0);
    assert.equal((await theirs.db.statementLine.deleteMany({ where: { documentId: first.id } })).count, 0);
    await refusedByDb(ping, client.statementLine.create({ data: { businessId: other.id, documentId: first.id, lineNo: 999, page: 1, section: "fees", date: new Date("2023-01-01"), description: "x", amountCents: 1 } }), /tenant differs/i);
    await refusedByDb(ping, client.statementDocument.create({ data: { businessId: other.id, accountId: account.id, format: "boa-checking", parserVersion: 1, last4: "2222", periodStart: new Date("2023-01-01"), periodEnd: new Date("2023-01-31"), openingCents: 0, closingCents: 0, tieOut: {}, sha256: "z", byteSize: 1, pageCount: 1 } }), /tenant differs/i);
    console.log("ok  another tenant sees and changes no document or line");

    // ---- moving the account takes its statements along, and back
    const move = (to: string | null) => moveAccount({ userId: owner.id, actor, accountId: account.id, toBusinessId: to, expectManual: 0 });
    for (const to of [other.id, null, shop.id]) {
      const moved = await move(to);
      assert.ok(moved.ok, JSON.stringify(moved));
      const tenants = [
        ...(await client.statementDocument.findMany({ where: { accountId: account.id }, select: { businessId: true } })),
        ...(await client.statementLine.findMany({ where: { document: { accountId: account.id } }, select: { businessId: true } })),
        ...(await client.bankTransaction.findMany({ where: { accountId: account.id }, select: { businessId: true } })),
      ];
      assert.deepEqual([...new Set(tenants.map((t) => t.businessId))], [to]);
    }
    console.log("ok  statements move with their account");

    // ---- delete the import; a locked month refuses it
    const lock = (month: string) => client.monthSnapshot.create({ data: { businessId: shop.id, month, status: "LOCKED", lockedAt: new Date(), dataJson: {}, inputsHash: "x" } });
    await service.deleteStatement(scope, { documentId: again.id, actor, expectManual: 0 }, store);
    const removed = await service.deleteStatement(scope, { documentId: first.id, actor, expectManual: 0 }, store);
    assert.ok(removed.ok && removed.rows === 16);
    assert.deepEqual([await client.statementDocument.count(), await client.statementLine.count(), await client.bankTransaction.count({ where: { accountId: account.id } }), files.size], [0, 0, 0, 0]);
    const feb = await upload(account.id, buildBoa(FEBRUARY));
    assert.ok((await importIt(feb.id)).ok);
    await service.deleteOriginal(scope, { documentId: feb.id, actor }, store);
    assert.deepEqual([files.size, (await rowsOf(feb.id)).length, await service.readOriginal(scope, feb.id, store)], [0, 3, null], "the rows stay");
    // ---- locked months (a lock cannot be lifted, so these months stay locked for the rest)
    await lock("2023-02");
    const refused = await service.deleteStatement(scope, { documentId: feb.id, actor, expectManual: 0 }, store);
    assert.ok(!refused.ok && /locked/.test(refused.reason));
    assert.equal((await rowsOf(feb.id)).length, 3);
    await lock("2023-01");
    const blocked = await upload(account.id, jan);
    assert.deepEqual(await codes(blocked.id), ["locked"]);
    const no = await importIt(blocked.id, { last4: true, differences: "IMPORT" });
    assert.ok(!no.ok && /2023-01: 16/.test(no.reason));
    assert.equal((await rowsOf(blocked.id)).length, 0);
    console.log("ok  delete import and delete original; locked months block both import and deletion");

    // ---- overlap with a bank connection (another tenant, so no month is locked)
    const item = await client.plaidItem.create({ data: { ownerUserId: owner.id, plaidItemId: "item-boa", environment: "sandbox", accessTokenEnc: encrypt("t"), institutionId: "ins_boa", institutionName: "Bank of America" } });
    const connected = await client.bankAccount.create({ data: { businessId: other.id, plaidItemId: item.id, plaidAccountId: "boa-9", name: "Checking", mask: "2222", type: "depository", included: true } });
    const plaid = (id: string, on: string, cents: number, extra: { authorizedDate?: Date } = {}) =>
      client.bankTransaction.create({ data: { businessId: other.id, accountId: connected.id, plaidTransactionId: id, date: new Date(on), amountCents: cents, rawDescription: id, ...extra } });
    await plaid("m-fee", "2023-01-18", 1_500);
    await plaid("m-payroll", "2023-01-22", 45_678, { authorizedDate: new Date("2023-01-19") });
    await plaid("m-check", "2023-01-24", 7_550);
    await plaid("m-transfer", "2023-01-31", 50_000);
    const over = await upload(connected.id, jan, theirs);
    const overlapPlan = async () => (await service.loadPreview(theirs, TZ, over.id))!.plan!;
    assert.deepEqual((await overlapPlan()).blocks.map((b) => b.code), ["not-synced"]);
    await client.plaidItem.update({ where: { id: item.id }, data: { lastSyncAt: new Date("2023-03-01T12:00:00Z") } });
    const plan = await overlapPlan();
    assert.deepEqual([plan.newRows.count, plan.overlap!.matched, plan.overlap!.statementOnly.map((l) => l.amountCents), plan.overlap!.plaidOnly], [11, 4, [1_600], []]);
    assert.deepEqual(plan.blocks.map((b) => b.code), ["differences"]);
    assert.equal((await importIt(over.id, {}, theirs)).ok, false);
    assert.equal((await importIt(over.id, { differences: "import" }, theirs)).ok, false, "the word exactly");
    const skipped = await importIt(over.id, { differences: "IMPORT" }, theirs);
    assert.ok(skipped.ok && skipped.imported === 11 && skipped.skipped === 5);
    assert.ok((await rowsOf(over.id)).every((r) => r.date.toISOString() < "2023-01-18"), "nothing on or after the bank connection's first day");
    assert.equal(await client.statementLine.count({ where: { documentId: over.id, disposition: "SKIPPED_OVERLAP" } }), 5);
    console.log("ok  overlap: matched and covered lines are skipped, differences need the typed word");

    // ---- a later sync delivers older history: no double counting, and hand decisions carry over
    const find = async (cents: number) => (await rowsOf(over.id)).find((r) => r.amountCents === cents)!;
    const rent = await find(300_000);
    const category = await client.category.findFirstOrThrow({ where: { businessId: other.id, treatment: "PNL_EXPENSE", archived: false } });
    await client.bankTransaction.update({ where: { id: rent.id }, data: { kind: "EXPENSE", categoryId: category.id, categorySource: "MANUAL", reviewStatus: "REVIEWED", confirmed: true } });
    const txn = (id: string, dollars: number, on: string): Txn => ({ transaction_id: id, account_id: "boa-9", amount: dollars, date: on, name: id, original_description: "ZELLE PAYMENT TO A LANDLORD", pending: false });
    page = { added: [txn("late-rent", 3000, "2023-01-07")], modified: [], removed: [] };
    await syncPlaidItem(theirs, item.id);
    const state = async () => {
      const s = await client.bankTransaction.findUniqueOrThrow({ where: { id: rent.id } });
      const p = await client.bankTransaction.findUniqueOrThrow({ where: { plaidTransactionId: "late-rent" } });
      return { s, p };
    };
    const { s, p } = await state();
    assert.deepEqual([!!s.supersededAt, s.supersededById, !!p.supersededAt, p.categorySource, p.categoryId], [true, p.id, false, "MANUAL", category.id]);
    await syncPlaidItem(theirs, item.id); // the same page again changes nothing
    assert.equal(await client.bankTransaction.count({ where: { accountId: connected.id, source: "STATEMENT", supersededAt: { not: null } } }), 1);
    page = { added: [], modified: [], removed: [{ transaction_id: "late-rent" }] };
    await syncPlaidItem(theirs, item.id);
    const revived = await client.bankTransaction.findUniqueOrThrow({ where: { id: rent.id } });
    assert.deepEqual([revived.supersededAt, revived.supersededById], [null, null], "the Plaid row went away again");
    console.log("ok  a synced row supersedes the statement row and takes its manual category; removal brings it back");

    // ---- in a locked month the statement row stays
    await client.monthSnapshot.create({ data: { businessId: other.id, month: "2023-01", status: "LOCKED", lockedAt: new Date(), dataJson: {}, inputsHash: "x" } });
    page = { added: [txn("after-lock", 85.99 + 3.13, "2023-01-11")], modified: [], removed: [] };
    await syncPlaidItem(theirs, item.id);
    const hardware = await find(8_912);
    const late = await client.bankTransaction.findUniqueOrThrow({ where: { plaidTransactionId: "after-lock" } });
    assert.deepEqual([hardware.supersededAt, !!late.supersededAt, late.supersededById, late.isLate], [null, true, hardware.id, false]);
    console.log("ok  locked month: the statement row stays and the Plaid row is superseded");

    // ---- connecting an account that only had statements takes it over
    const savings = await banks.createStatementAccount(actor, { businessId: shop.id, institutionName: "Bank of America", name: "Savings", mask: "7777", type: "depository", subtype: "savings" });
    const count = await client.bankAccount.count();
    await banks.createWithAccounts(
      { plaidItemId: "item-new", environment: "sandbox", accessTokenEnc: "x", institutionId: "ins_boa", institutionName: "Bank of America" },
      [{ plaidAccountId: "sav-1", name: "Advantage Savings", mask: "7777", type: "depository", subtype: "savings", included: true }, { plaidAccountId: "new-2", name: "Card", mask: "7777", type: "credit", subtype: "credit card", included: true }],
    );
    const adopted = await client.bankAccount.findUniqueOrThrow({ where: { id: savings.id } });
    assert.deepEqual([adopted.plaidAccountId, adopted.businessId, adopted.ownerUserId, adopted.institutionName, adopted.name], ["sav-1", shop.id, null, null, "Advantage Savings"]);
    assert.equal(await client.bankAccount.count(), count + 1, "only the card is a new account");
    console.log("ok  attach on connect: same owner, bank, last four and type");

    // ---- coverage
    const months = await loadGaps(theirs.db, await client.business.findUniqueOrThrow({ where: { id: other.id } }), ["2022-12", "2023-01"], new Date("2023-03-02T12:00:00Z"));
    const boa = months.map((m) => [m.month, m.accounts.find((a) => a.name.includes("2222"))?.cover ?? "full"]);
    assert.deepEqual(boa, [["2022-12", "none"], ["2023-01", "full"]]);
    console.log("ok  coverage per month from the connection and the imported statements");

    // ---- one file, several accounts: a preview each, matched by their numbers; unknown ones are left to add or skip
    const chase = (mask: string) => banks.createStatementAccount(actor, { businessId: shop.id, institutionName: "Chase", name: `Chase ${mask}`, mask, type: "depository", subtype: "checking" });
    const checking = await chase("3333");
    const both = buildChaseChecking(CHECKING_DEC);
    const half = await uploadAll("", both);
    assert.deepEqual([half.documents.map((d) => d.last4), half.unmatched], [["3333"], [{ last4: "4444", bank: "Chase", kind: "savings" }]]);
    assert.equal((await client.statementDocument.findUniqueOrThrow({ where: { id: half.documents[0].id } })).accountId, checking.id);
    const nobody = await uploadAll("", both, theirs);
    assert.deepEqual([nobody.documents, nobody.unmatched.map((u) => u.last4)], [[], ["3333", "4444"]], "another tenant's accounts are never matched");
    const savingsChase = await chase("4444");
    const all = await uploadAll("", both);
    assert.deepEqual(all.documents.map((d) => [d.last4, d.existing]), [["3333", true], ["4444", false]]);
    const [one, two] = await Promise.all(all.documents.map((d) => client.statementDocument.findUniqueOrThrow({ where: { id: d.id } })));
    assert.deepEqual([one.sha256 === two.sha256, two.accountId, one.blobKey === two.blobKey], [true, savingsChase.id, false]);
    assert.deepEqual([await codes(one.id), await codes(two.id)], [[], []]);
    assert.ok((await importIt(one.id)).ok);
    const bought = await client.bankTransaction.findFirstOrThrow({ where: { accountId: checking.id, amountCents: 6_000 } });
    assert.deepEqual([bought.date.toISOString().slice(0, 10), bought.authorizedDate?.toISOString().slice(0, 10)], ["2026-01-02", "2025-12-31"]);
    assert.equal((await client.statementDocument.findUniqueOrThrow({ where: { id: two.id } })).status, "PREVIEW", "import is per account");
    const empty = await importIt(two.id);
    assert.ok(empty.ok && empty.imported === 0, "an account with no activity");
    assert.ok(Object.is(planImport({ format: "boa-checking", last4: "1", periodStart: "2025-01-01", periodEnd: "2025-01-31", tieOutOk: true, account: { institution: "Bank of America", type: "depository", mask: "1", connected: false, lastSyncDay: null }, otherMasks: [], lines: [], plaidRows: [], lockedMonths: new Set<string>(), imported: [] }).newRows.inCents, 0), "nothing new is 0, not -0");
    await assert.rejects(upload("", both), /already been imported/);
    // "no tenant" is no way round it: a statement is where its account is
    await refusedByDb(ping, client.statementLine.create({ data: { documentId: one.id, lineNo: 999, page: 1, section: "fees", date: new Date("2026-01-01"), description: "x", amountCents: 1 } }), /tenant differs/i);
    await refusedByDb(ping, client.statementDocument.update({ where: { id: two.id }, data: { businessId: null } }), /tenant differs|foreign key/i);
    await refusedByDb(ping, client.bankTransaction.update({ where: { id: bought.id }, data: { supersededById: "no-such-row" } }), /foreign key/i);
    // a synced row that one of the imported rows had replaced counts again when the import goes
    const replaced = await client.bankTransaction.create({ data: { businessId: shop.id, accountId: checking.id, plaidTransactionId: "replaced", date: new Date("2026-01-02"), amountCents: 6_000, rawDescription: "X", supersededAt: new Date(), supersededById: bought.id } });
    assert.ok(files.has(two.blobKey!));
    await service.deleteOriginal(scope, { documentId: one.id, actor }, store);
    assert.ok(!files.has(one.blobKey!) && !files.has(two.blobKey!), "every copy of the file goes");
    console.log("ok  several accounts in one file: a preview and an import each, matched by number");

    const manual = await client.bankTransaction.count({ where: { statementLine: { documentId: one.id }, categorySource: "MANUAL" } });
    assert.ok((await service.deleteStatement(scope, { documentId: one.id, actor, expectManual: manual }, store)).ok);
    const revivedRow = await client.bankTransaction.findUniqueOrThrow({ where: { id: replaced.id } });
    assert.deepEqual([revivedRow.supersededAt, revivedRow.supersededById], [null, null]);
    console.log("ok  deleting an import brings back the synced rows its rows had replaced");

    const audit = JSON.stringify(await client.auditLog.findMany());
    for (const words of ["LANDLORD", "PAYOUTCO", "1111"]) assert.ok(!audit.includes(words), `the audit log quotes a statement: ${words}`);
  } finally {
    await h.close();
  }
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
