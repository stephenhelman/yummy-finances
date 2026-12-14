// Two tenants, through the call sites the app really uses: every tenant page is rendered, as an owner and as a read-only
// viewer, and must show nothing of the other tenant (and write nothing); bank sync, Clover refund linking, month locking,
// the sync summary, settings and bank connections each touch only the tenant they run for. Throwaway database; Plaid faked.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Module from "node:module";
import { PlaidApi } from "plaid";
import { SESSION_COOKIE, createSessionToken } from "../src/lib/session";
import { tenantHarness, MONTH, type SeededTenant } from "./lib/tenant-harness";

let cookie: string | undefined;
const jar = { get: (name: string) => (name === SESSION_COOKIE && cookie ? { name, value: cookie } : undefined), set: () => {}, delete: () => {} };
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
let path = "/t/shop";
loader._load = (request, ...rest) => {
  if (request === "next/headers") return { cookies: async () => jar };
  if (request === "next/cache") return { revalidatePath: () => {} };
  const real = load(request, ...rest) as object;
  return request === "next/navigation" ? { ...real, usePathname: () => path, useRouter: () => ({ refresh() {}, replace() {} }) } : real;
};

const answer = async (data: unknown) => ({ data }) as never;
let page: { added: unknown[]; modified: unknown[]; removed: unknown[] } = { added: [], modified: [], removed: [] };
Object.assign(PlaidApi.prototype, {
  itemGet: () => answer({ item: { institution_id: "ins_test", error: null, consent_expiration_time: null } }),
  accountsGet: () => answer({ item: { institution_id: "ins_test" }, accounts: [] }),
  transactionsSync: () => answer({ ...page, next_cursor: "cursor-1", has_more: false }),
});

async function main() {
  Object.assign(process.env, { AUTH_SECRET: "a".repeat(40), ENCRYPTION_KEY: randomBytes(32).toString("base64"), PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "test", PLAID_SECRET: "test" });
  for (const k of Object.keys(process.env)) if (/^(CLOVER_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL)/.test(k)) delete process.env[k];

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const { encrypt } = await import("../src/lib/crypto");
  const { systemScope, tenantScope } = await import("../src/lib/system/scope");
  const { createElement } = await import("react");
  const { renderToReadableStream } = await import("react-dom/server");
  const errors: string[] = [];
  const log = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));

  try {
    for (const t of [shop, other]) await client.plaidItem.updateMany({ where: { businessId: t.id }, data: { accessTokenEnc: encrypt(`access-${t.id}`) } });
    const person = async (email: string, role: "OWNER" | "ADMIN" | "VIEWER") => {
      const u = await client.user.create({ data: { email } });
      for (const t of [shop, other]) await client.membership.create({ data: { userId: u.id, businessId: t.id, role } });
    };
    await person("owner@example.test", "OWNER");
    await person("viewer@example.test", "VIEWER");

    // one imported statement each, so the statement pages have something to show (and to keep apart)
    for (const t of [shop, other]) {
      const doc = await client.statementDocument.create({
        data: { id: `doc-${t.id}`, businessId: t.id, accountId: t.accountId, format: "boa-checking", parserVersion: 1, last4: "0000", periodStart: new Date("2025-01-01"), periodEnd: new Date("2025-01-31"), openingCents: 0, closingCents: 100, tieOut: { ok: true, checks: [] }, sha256: t.id, byteSize: 1, pageCount: 1, status: "IMPORTED", blobKey: `secret-key-${t.id}` },
      });
      await client.statementLine.create({ data: { businessId: t.id, documentId: doc.id, lineNo: 1, page: 1, section: "deposits", date: new Date("2025-01-02"), description: `LINE OF ${t.name}`, amountCents: -100, disposition: "SKIPPED_OVERLAP" } });
    }

    /** Everything one tenant has. */
    const rows = async (id: string) =>
      JSON.stringify(
        await Promise.all([
          client.business.findUnique({ where: { id } }),
          client.plaidItem.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.bankAccount.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.bankTransaction.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.category.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.rule.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.cloverRefund.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.monthSnapshot.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.auditLog.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.jobRun.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.statementDocument.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
          client.statementLine.findMany({ where: { businessId: id }, orderBy: { id: "asc" } }),
        ]),
      );

    // ---- every page, rendered with its async parts
    const PAGES: [string, Record<string, string>, Record<string, string>, "VIEWER" | "ADMIN"][] = [
      ["layout", {}, {}, "VIEWER"],
      ["page", {}, {}, "VIEWER"],
      ["connections/page", {}, {}, "VIEWER"],
      ["transactions/page", {}, { month: MONTH }, "VIEWER"],
      ["review/page", {}, { month: MONTH }, "VIEWER"],
      ["rules/page", {}, {}, "VIEWER"],
      ["rules/page", {}, { tab: "people" }, "VIEWER"],
      ["rules/page", {}, { tab: "categories" }, "VIEWER"],
      ["reports/page", {}, {}, "VIEWER"],
      ["reports/[month]/page", { month: MONTH }, {}, "VIEWER"],
      ["reports/year/page", {}, { year: MONTH.slice(0, 4) }, "VIEWER"],
      ["reports/[month]/lock/page", { month: MONTH }, {}, "ADMIN"],
      ["reports/file-past/page", {}, { from: MONTH, to: MONTH }, "ADMIN"],
      ["settings/page", {}, {}, "ADMIN"],
      ["statements/page", {}, {}, "ADMIN"],
    ];
    const render = async (file: string, slug: string, params: Record<string, string>, query: Record<string, string>) => {
      path = `/t/${slug}`;
      const mod = (await import(`../src/app/t/[slug]/${file}`)) as { default: (props: unknown) => Promise<unknown> };
      const failed: unknown[] = [];
      const tree = await mod.default({ children: null, params: Promise.resolve({ slug, ...params }), searchParams: Promise.resolve(query) });
      const stream = await renderToReadableStream(createElement("div", null, tree as never), { onError: (e) => void failed.push(e) });
      await stream.allReady;
      assert.deepEqual(failed, [], `${slug} ${file} failed to render`);
      return new Response(stream).text();
    };
    const marks = (t: SeededTenant) => [t.name, t.accountId, t.ruleId, t.categoryId, ...t.txnIds, `doc-${t.id}`];
    for (const [email, role] of [["owner@example.test", "OWNER"], ["viewer@example.test", "VIEWER"]] as const) {
      cookie = await createSessionToken(email);
      for (const [mine, slug, theirs] of [[shop, "shop", other], [other, "other-llc", shop]] as const) {
        const before = [await rows(shop.id), await rows(other.id)];
        let html = "";
        for (const [file, params, query, need] of PAGES) {
          if (role === "VIEWER" && need === "ADMIN") continue;
          // the header's switcher names the person's other tenants on purpose (test-tenant-admin checks it lists only theirs)
          const out = (await render(file, slug, params, query)).replace(/<details class="switcher">[\s\S]*?<\/details>/, "");
          for (const mark of marks(theirs)) assert.ok(!out.includes(mark), `${role} ${slug} ${file} shows the other tenant's ${mark}`);
          html += out;
        }
        if (role !== "VIEWER") {
          const detail = await render("statements/[id]/page", slug, { id: `doc-${mine.id}` }, {});
          assert.ok(detail.includes(`LINE OF ${mine.name}`) && !detail.includes(`secret-key-`), `${slug} statement page`);
          await assert.rejects(render("statements/[id]/page", slug, { id: `doc-${theirs.id}` }, {}), "another tenant's statement is not found");
          html += detail;
        }
        for (const mark of [mine.name, mine.txnIds[0], mine.ruleId, `${mine.name} checking`]) assert.ok(html.includes(mark), `${role} ${slug} pages never showed ${mark}`);
        assert.deepEqual([await rows(shop.id), await rows(other.id)], before, `${role} ${slug}: reading a page wrote something`);
      }
    }
    // ---- the POS parts of the pages: hidden with no connector, shown from the tenant's own
    {
      cookie = await createSessionToken("owner@example.test");
      const POS = ["Point of sale", 'aria-label="Clover, checking connection"', 'id="clover-h"', "Net sales are sales minus refunds", "Clover sales"];
      const pages = async (slug: string) => (await render("page", slug, {}, {})) + (await render("connections/page", slug, {}, {}));
      const none = await pages("other-llc");
      for (const mark of POS) assert.ok(!none.includes(mark), `no connector, but the pages show: ${mark}`);
      assert.ok(!(await render("reports/page", "other-llc", {}, {})).includes("Sales tax in revenue"));

      const secret = encrypt("their-clover-token");
      await client.connector.create({ data: { businessId: other.id, type: "CLOVER", externalId: "THEIRMERCHANT", externalName: "Their Merchant", credentialsEnc: secret } });
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response(JSON.stringify({ name: "Their Merchant" }))) as typeof fetch;
      try {
        const shown = await pages("other-llc");
        for (const mark of ["Point of sale", "Their Merchant", 'id="clover-h"']) assert.ok(shown.includes(mark), `connector, but no ${mark}`);
        for (const hidden of [secret, "their-clover-token", "THEIRMERCHANT"]) assert.ok(!shown.includes(hidden), "the page gives away credentials");
        // Clover refuses the token: the sync records it, and the pages say so instead of crashing
        globalThis.fetch = (async () => new Response("denied", { status: 401 })) as typeof fetch;
        const { runAndRecordManualSync } = await import("../src/lib/sync-now");
        const theirScope = systemScope(other.id);
        const noBanks = { ...theirScope, banks: { ...theirScope.banks, list: (async () => []) as never } };
        const { summary } = await runAndRecordManualSync(noBanks, await client.business.findUniqueOrThrow({ where: { id: other.id } }), "t");
        assert.equal(summary.ok, false);
        const row = await client.connector.findFirstOrThrow({ where: { businessId: other.id } });
        assert.deepEqual([row.status, row.lastErrorCode], ["ERROR", "HTTP_401"]);
        const refused = await pages("other-llc");
        for (const mark of ["badge-bad", ">Problem<", "Clover turned down the access token", "HTTP_401"]) assert.ok(refused.includes(mark), `refused token, but no ${mark}`);
        assert.ok(!refused.includes("their-clover-token"));

        const shopPages = await pages("shop");
        assert.ok(!shopPages.includes("Their Merchant") && !shopPages.includes("Point of sale"), "the shop shows another tenant's connector");
      } finally {
        globalThis.fetch = realFetch;
        // leave the tenant as the checks below expect it: never synced, no POS
        await client.auditLog.deleteMany({ where: { businessId: other.id, action: "sync_result" } });
        await client.connector.deleteMany({ where: { businessId: other.id } });
      }
    }
    assert.deepEqual(errors, [], "errors logged while rendering");

    const business = (t: SeededTenant) => client.business.findUniqueOrThrow({ where: { id: t.id } });
    const shopScope = systemScope(shop.id);
    let theirs = await rows(other.id);
    const untouched = async (what: string) => assert.equal(await rows(other.id), theirs, `${what}: touched the other tenant`);

    // ---- bank connections: an Item with none of this tenant's accounts is no id at all
    const { checkItemHealth, refreshAccounts, completeReconnect, createUpdateLinkToken } = await import("../src/lib/plaid");
    const theirItem = (await client.bankAccount.findFirstOrThrow({ where: { businessId: other.id } })).plaidItemId!;
    const myItem = (await client.bankAccount.findFirstOrThrow({ where: { businessId: shop.id } })).plaidItemId!;
    for (const attempt of [
      () => checkItemHealth(shopScope.banks, theirItem),
      () => refreshAccounts(shopScope.banks, theirItem),
      () => shopScope.banks.update(theirItem, { institutionName: "Taken" }),
      () => shopScope.banks.updateAccount(theirItem, "nothing", { name: "x", mask: null, type: null, subtype: null }),
      () => shopScope.banks.addAccount(theirItem, { plaidAccountId: "sneaky", name: "Sneaky", mask: null, type: null, subtype: null }),
    ]) await assert.rejects(attempt());
    assert.equal(typeof completeReconnect, "function");
    assert.equal(typeof createUpdateLinkToken, "function");
    assert.equal(await shopScope.banks.find(theirItem), null);
    assert.deepEqual((await shopScope.banks.list()).map((i) => i.id), [myItem]);
    await untouched("bank connections");
    const reader = tenantScope({ businessId: shop.id, role: "VIEWER" });
    await assert.rejects(reader.banks.update(myItem, { institutionName: "x" }), /read-only/);

    // ---- bank sync: add, change and remove, all on this tenant
    const { syncPlaidItem } = await import("../src/lib/plaid/sync");
    await assert.rejects(syncPlaidItem(shopScope, theirItem));
    const accountId = (await client.bankAccount.findUniqueOrThrow({ where: { id: shop.accountId } })).plaidAccountId;
    const txn = (id: string, amount: number) => ({ transaction_id: id, account_id: accountId, amount, date: `${MONTH}-20`, name: "ACME SUPPLY CO", original_description: "ACME SUPPLY CO", pending: false });
    page = { added: [txn("sync-1", 5)], modified: [txn("txn-shop-0", 99)], removed: [{ transaction_id: "txn-shop-1" }] };
    const synced = await syncPlaidItem(shopScope, myItem);
    assert.equal(synced.outcome, "synced");
    assert.deepEqual(synced.outcome === "synced" && [synced.counts.created, synced.counts.updated, synced.counts.removed, synced.rulesError], [1, 1, 1, undefined]);
    assert.equal((await client.bankTransaction.findUniqueOrThrow({ where: { plaidTransactionId: "sync-1" } })).businessId, shop.id);
    assert.equal((await client.plaidItem.findUniqueOrThrow({ where: { id: myItem } })).cursor, "cursor-1");
    await untouched("bank sync");

    // Plaid ids are unique across the database: a page that names the other tenant's row must not reach it
    page = { added: [], modified: [], removed: [{ transaction_id: "txn-other-0" }] };
    await syncPlaidItem(shopScope, myItem);
    await untouched("removing another tenant's transaction id");

    // ---- the manual sync and its summary
    const { runAndRecordManualSync, getLastSyncSummary } = await import("../src/lib/sync-now");
    page = { added: [], modified: [], removed: [] };
    await runAndRecordManualSync(shopScope, await business(shop), "owner@example.test");
    assert.ok(await getLastSyncSummary(shopScope.db, shop.id));
    assert.equal(await getLastSyncSummary(systemScope(other.id).db, other.id), null);
    await untouched("manual sync");

    // ---- Clover refund linking (raw SQL)
    for (const t of [shop, other]) {
      const payment = await client.cloverPayment.findFirstOrThrow({ where: { businessId: t.id } });
      await client.cloverRefund.create({ data: { businessId: t.id, cloverId: `ref-${t.id}`, cloverPaymentId: payment.cloverId, createdTime: payment.createdTime, saleTime: payment.saleTime, saleTimeSource: "SERVER", amountCents: 1, status: "SUCCESS", raw: {} } });
    }
    theirs = await rows(other.id);
    const { linkCloverRefunds } = await import("../src/lib/system/clover-refunds");
    assert.equal(await linkCloverRefunds(shop.id), 1);
    await untouched("refund linking");

    // ---- month locking
    const { prismaCloseDeps } = await import("../src/lib/report/close-store");
    const deps = prismaCloseDeps(shopScope, await business(shop), "owner@example.test");
    assert.equal((await deps.lock(MONTH, await deps.liveReport(MONTH), "hash")).created, true);
    await deps.recordSent(MONTH, new Date());
    await deps.audit("report.test", { month: MONTH });
    await untouched("month locking");
    await assert.rejects(prismaCloseDeps(reader, await business(shop), "viewer").lock("2026-02", await deps.liveReport("2026-02"), "h"), /read-only/);

    // ---- Send test report: to whoever pressed it and nobody else, whatever the recipients and owners are
    {
      await person("admin@example.test", "ADMIN");
      await client.business.update({ where: { id: shop.id }, data: { workbookName: "Shop Books", reportRecipients: ["reports@example.test"] } });
      const { sendTestAction } = await import("../src/app/t/[slug]/reports/close-actions");
      const form = new FormData();
      form.set("month", MONTH);
      const mailed: { recipients: string[]; test?: boolean; workbookName?: string }[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body);
        if (body.type !== "ping") mailed.push(body);
        return new Response(JSON.stringify({ ok: true, scriptVersion: 2 }));
      }) as typeof fetch;
      Object.assign(process.env, { APPS_SCRIPT_URL: "https://script.example/exec", APPS_SCRIPT_SECRET: "s".repeat(20) });
      const press = () => sendTestAction("shop", form).then(() => "", (e: { digest?: string }) => decodeURIComponent(String(e.digest ?? e).replace(/\+/g, " ")));
      try {
        for (const email of ["owner@example.test", "admin@example.test"]) {
          mailed.length = 0;
          cookie = await createSessionToken(email);
          assert.match(await press(), /sent to you/);
          assert.deepEqual(mailed.map((p) => [p.recipients, p.test, p.workbookName]), [[[email], true, "Shop Books TEST"]]);
        }
        mailed.length = 0;
        cookie = await createSessionToken("viewer@example.test");
        await press();
        // the emergency passcode stands for the platform admin but is nobody's inbox
        await client.user.update({ where: { email: "owner@example.test" }, data: { isPlatformAdmin: true } });
        Object.assign(process.env, { LOGIN_PASSCODE: "p".repeat(24) });
        cookie = await createSessionToken("", Date.now(), "passcode");
        assert.match(await press(), /Sign in with your email/);
        assert.deepEqual(mailed, [], "a viewer or a passcode sends nothing");
      } finally {
        globalThis.fetch = realFetch;
        delete process.env.APPS_SCRIPT_URL;
        delete process.env.APPS_SCRIPT_SECRET;
        delete process.env.LOGIN_PASSCODE;
      }
    }

    // ---- settings: only the tenant's own row, only OWNER or ADMIN, audited when it changes
    await assert.rejects(reader.settings.setSalesTaxInRevenue(true, "viewer"), /read-only/);
    const audits = () => client.auditLog.count({ where: { businessId: shop.id, action: "business.salesTaxInRevenue" } });
    assert.equal(await shopScope.settings.setSalesTaxInRevenue(true, "owner"), true);
    assert.equal(await shopScope.settings.setSalesTaxInRevenue(true, "owner"), false);
    assert.equal((await business(shop)).salesTaxInRevenue, true);
    assert.equal(await audits(), 1);
    assert.equal((await shopScope.settings.get()).id, shop.id);
    await untouched("settings");
  } finally {
    console.error = log;
    await h.close();
  }
  console.log("ok  scoped sites: every page and write path stays inside its tenant");
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
