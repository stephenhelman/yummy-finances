// Creating tenants (blank and copied), their system categories, settings, members, the header switcher, and the report
// variants: BANK income, PERSONAL "Income & spending", no income, and a tenant without the special lines. Throwaway
// database; Clover is faked; nothing reads .env.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Module from "node:module";
import { SESSION_COOKIE, createSessionToken } from "../src/lib/session";
import { tenantHarness, MONTH } from "./lib/tenant-harness";

let cookie: string | undefined;
const jar = { get: (name: string) => (name === SESSION_COOKIE && cookie ? { name, value: cookie } : undefined), set: () => {}, delete: () => {} };
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
let path = "/";
loader._load = (request, ...rest) => {
  if (request === "next/headers") return { cookies: async () => jar };
  if (request === "next/cache") return { revalidatePath: () => {} };
  const real = load(request, ...rest) as object;
  return request === "next/navigation" ? { ...real, usePathname: () => path, useRouter: () => ({ refresh() {}, replace() {} }) } : real;
};

async function main() {
  Object.assign(process.env, { AUTH_SECRET: "a".repeat(40), ENCRYPTION_KEY: randomBytes(32).toString("base64"), PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "test", PLAID_SECRET: "test" });
  for (const k of Object.keys(process.env)) if (/^(CLOVER_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL|ENCRYPTION_KEY_PREVIOUS)/.test(k)) delete process.env[k];

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const { createTenant, copyChoices, mayCreateTenants } = await import("../src/lib/system/create-tenant");
  const { systemScope, tenantScope } = await import("../src/lib/system/scope");
  const { systemCategories } = await import("../src/lib/report/system-categories");
  const { classificationIsReady } = await import("../src/lib/review/gate");
  const { prismaClassifyStore } = await import("../src/lib/review/prisma-store");
  const { classifyManually, setRuleActive } = await import("../src/lib/review/service");
  const { applyRules } = await import("../src/lib/rules/apply");
  const { validateRule } = await import("../src/lib/rules/types");
  const { buildLiveReport } = await import("../src/lib/report/load");
  const { loadYear } = await import("../src/lib/report/load-year");
  const { toCsv } = await import("../src/lib/report/year");
  const { unreviewedCount } = await import("../src/lib/report/close");
  const { createElement } = await import("react");
  const { renderToReadableStream } = await import("react-dom/server");

  const render = async (file: string, params: Record<string, string> = {}, query: Record<string, string> = {}) => {
    path = params.slug ? `/t/${params.slug}` : "/";
    const mod = (await import(`../src/app/${file}`)) as { default: (props: unknown) => Promise<unknown> };
    const tree = await mod.default({ children: null, params: Promise.resolve(params), searchParams: Promise.resolve(query) });
    const failed: unknown[] = [];
    const stream = await renderToReadableStream(createElement("div", null, tree as never), { onError: (e) => void failed.push(e) });
    await stream.allReady;
    assert.deepEqual(failed, [], `${file} failed to render`);
    return new Response(stream).text();
  };

  try {
    const user = (email: string, extra: object = {}) => client.user.create({ data: { email, ...extra } });
    const join = (userId: string, businessId: string, role: "OWNER" | "ADMIN" | "VIEWER") => client.membership.create({ data: { userId, businessId, role } });
    const owner = await user("owner@example.test");
    const admin = await user("admin@example.test", { isPlatformAdmin: true });
    const viewer = await user("viewer@example.test");
    const stranger = await user("stranger@example.test");
    await join(owner.id, shop.id, "OWNER");
    await join(admin.id, shop.id, "ADMIN");
    await join(viewer.id, shop.id, "VIEWER");
    await join(stranger.id, other.id, "OWNER");

    // things a copy must never bring: a connector, an account-scoped rule, rules about a person or an account number
    await client.connector.create({ data: { businessId: shop.id, type: "CLOVER", externalId: "SHOPMERCHANT", credentialsEnc: "x" } });
    const wages = await client.category.findFirstOrThrow({ where: { businessId: shop.id, key: "wages" } });
    const rule = (key: string, pattern: string, extra: object = {}) =>
      client.rule.create({ data: { businessId: shop.id, key, name: key, pattern, direction: "OUT", kind: "EXPENSE", categoryId: wages.id, ...extra } });
    const scoped = await rule("test:scoped", "SCOPED", { accounts: [{ institution: "Chase" }] });
    const zelle = await rule("zelle:pat:out", "^ZELLE PAYMENT TO PAT$", { matchType: "REGEX" });
    const numbered = await rule("test:chk", "TRANSFER TO CHK 3831");

    // ---- who may create
    assert.deepEqual(await Promise.all([admin, owner, viewer].map((u) => mayCreateTenants(u.id))), [true, true, false]);
    const input = (slug: string, o: object = {}) => ({ name: slug, slug, type: "BUSINESS" as const, incomeSource: "BANK" as const, timezone: "America/Denver", ...o });
    const refused = async (p: Promise<{ ok: boolean; error?: string }>, why: RegExp) => {
      const r = await p;
      assert.equal(r.ok, false);
      assert.match(r.error!, why);
    };
    await refused(createTenant(viewer.id, "v", input("nope"), null), /Only the platform admin or an owner/);
    await refused(createTenant(owner.id, "o", input("Bad Slug"), null), /web address name/);
    await refused(createTenant(owner.id, "o", input("shop"), null), /taken/);
    await refused(createTenant(owner.id, "o", input("p", { type: "PERSONAL", incomeSource: "POS" }), null), /income/);
    await refused(createTenant(owner.id, "o", input("p", { timezone: "Mars/Olympus" }), null), /timezone/);
    await refused(createTenant(owner.id, "o", input("peek"), { from: "other-llc", categoryIds: [], ruleIds: [], quickPicks: true }), /copy from one you belong to/);
    assert.equal(await copyChoices(owner.id, "other-llc"), null);
    assert.equal(await client.business.count(), 2, "nothing was created by a refusal");

    const keys = async (businessId: string) => (await client.category.findMany({ where: { businessId, key: { not: null } } })).map((c) => c.key!).sort();
    const bring = async (businessId: string) => Promise.all([client.bankAccount.count({ where: { businessId } }), client.bankTransaction.count({ where: { businessId } }), client.connector.count({ where: { businessId } }), client.monthSnapshot.count({ where: { businessId } })]);

    // ---- blank tenants: the system categories and nothing else
    for (const [slug, type, incomeSource] of [["blank-pos", "BUSINESS", "POS"], ["blank-bank", "BUSINESS", "BANK"], ["blank-none", "BUSINESS", "NONE"], ["me", "PERSONAL", "BANK"], ["me-none", "PERSONAL", "NONE"]] as const) {
      const r = await createTenant(owner.id, "owner", input(slug, { type, incomeSource }), null);
      assert.ok(r.ok, slug);
      assert.deepEqual(await keys(r.id), systemCategories(type, incomeSource).map((c) => c.key).sort(), slug);
      assert.equal(await client.category.count({ where: { businessId: r.id } }), systemCategories(type, incomeSource).length);
      for (const must of ["other-transfers", "payments", "personal-misc"]) assert.ok((await keys(r.id)).includes(must), `${slug}: ${must}`);
      assert.equal((await keys(r.id)).includes("other-income"), incomeSource !== "NONE", slug);
      assert.equal(await classificationIsReady(client, r.id), true, "ready marker");
      assert.deepEqual(await bring(r.id), [0, 0, 0, 0]);
      const members = await client.membership.findMany({ where: { businessId: r.id } });
      assert.deepEqual(members.map((m) => [m.userId, m.role]), [[owner.id, "OWNER"]], "only the creator, as owner");
    }

    // ---- a copy
    const choices = (await copyChoices(admin.id, "shop"))!;
    const offered = choices.rules.map((r) => r.id);
    assert.ok(offered.includes(shop.ruleId));
    for (const r of [scoped, zelle, numbered]) assert.ok(!offered.includes(r.id), `${r.key} is offered`);
    const made = await createTenant(owner.id, "owner", input("llc"), {
      from: "shop", categoryIds: choices.categories.map((c) => c.id), ruleIds: [shop.ruleId, scoped.id, zelle.id, numbered.id, other.ruleId], quickPicks: true,
    });
    assert.ok(made.ok);
    assert.equal(made.rules, 1, "forced ids of rules that aren't offered are ignored");
    const copied = await client.rule.findMany({ where: { businessId: made.id }, include: { category: true } });
    assert.deepEqual(copied.map((r) => [r.key, r.category?.businessId]), [["test:acme", made.id]]);
    const names = async (businessId: string) => (await client.category.findMany({ where: { businessId, archived: false } })).map((c) => c.name);
    const mine = await names(made.id);
    for (const n of await names(shop.id)) assert.ok(mine.includes(n), `copy lost ${n}`);
    assert.ok((await client.category.count({ where: { businessId: made.id, quickPickOrder: { not: null } } })) > 0);
    assert.deepEqual(await bring(made.id), [0, 0, 0, 0], "no accounts, transactions, connectors or reports");
    assert.deepEqual((await client.business.findUniqueOrThrow({ where: { id: made.id } })).reportRecipients, []);
    // a ticked rule brings its category even with nothing else ticked
    const bare = await createTenant(owner.id, "owner", input("bare"), { from: "shop", categoryIds: [], ruleIds: [shop.ruleId], quickPicks: false });
    assert.ok(bare.ok && bare.rules === 1 && bare.categories === 1);

    // ---- income rules: BANK tenants only
    const def = { id: "r", name: "r", pattern: "CLIENT", matchType: "EXACT", target: "normalized", direction: "in", kind: "OTHER_INCOME", categoryName: "Income", priority: 1, confirmed: true, source: "USER" } as const;
    assert.deepEqual(validateRule(def, "BANK"), []);
    for (const source of ["POS", "NONE", undefined] as const) assert.match(validateRule(def, source).join(), /never by a rule/);
    const bankTxns = async (businessId: string, tag: string, rows: [string, number][]) => {
      const item = await client.plaidItem.create({ data: { plaidItemId: `item-${tag}`, environment: "sandbox", accessTokenEnc: "x", ownerUserId: owner.id } });
      const account = await client.bankAccount.create({ data: { businessId, plaidItemId: item.id, plaidAccountId: `a-${tag}`, name: "Checking", type: "depository", included: true } });
      const ids: string[] = [];
      for (const [i, [raw, cents]] of rows.entries()) ids.push((await client.bankTransaction.create({ data: { businessId, accountId: account.id, plaidTransactionId: `${tag}-${i}`, date: new Date(`${MONTH}-0${i + 1}T00:00:00Z`), amountCents: cents, rawDescription: raw } })).id);
      return ids;
    };
    const ids = await bankTxns(made.id, "llc", [["BIG CLIENT", -500_00], ["BIG CLIENT", -250_00], ["ACME SUPPLY CO", 40_00], ["UNKNOWN DEPOSIT", -9_00]]);
    const llcDb = systemScope(made.id).db;
    const llc = () => client.business.findUniqueOrThrow({ where: { id: made.id } });
    const store = (source: "BANK" | "POS" = "BANK") => prismaClassifyStore(llcDb, made.id, "owner", source);
    await applyRules(store(), { all: true });
    assert.equal(unreviewedCount(await buildLiveReport(llcDb, await llc(), MONTH)) >= 3, true, "unreviewed deposits count as unreviewed");
    const income = await client.category.findFirstOrThrow({ where: { businessId: made.id, key: "other-income" } });
    const posTry = await classifyManually(store("POS"), { txnId: ids[0], value: `cat:${income.id}`, always: true });
    assert.equal(posTry.ok, false, "a POS tenant makes no income rule");
    assert.equal(await client.rule.count({ where: { businessId: made.id, kind: "OTHER_INCOME" } }), 0);
    const done = await classifyManually(store(), { txnId: ids[0], value: `cat:${income.id}`, always: true });
    assert.ok(done.ok && done.rulesSaved === 1);
    const second = await client.bankTransaction.findUniqueOrThrow({ where: { id: ids[1] } });
    assert.deepEqual([second.kind, second.categoryId, second.categorySource], ["OTHER_INCOME", income.id, "RULE"], "the rule files the next deposit");

    // ---- the BANK report: deposits are the revenue, nothing from Clover
    let report = await buildLiveReport(llcDb, await llc(), MONTH);
    assert.deepEqual(report.revenue.lines.map((l) => [l.label, l.cents]), [["Other Income", 750_00]], "the copied income category keeps its name");
    assert.deepEqual([report.revenue.grossRevenueCents, report.netIncomeCents, report.netSalesCents], [750_00, 710_00, 750_00]);
    assert.doesNotMatch(JSON.stringify(report), /Total Revenue\/Sales|Sales Returns|Discounts|Clover|Tips:|Sales tax:/);
    assert.deepEqual(report.ratioKeys, ["laborPct", "productPct", "primePct", "rentPct"]);

    assert.ok(!toCsv((await loadYear(llcDb, await llc(), "2026")).table).includes("-0.00"), "an empty income line is 0.00, not -0.00");
    cookie = await createSessionToken("owner@example.test");
    const unnamed = await render("t/[slug]/reports/[month]/page", { slug: "llc", month: MONTH });
    assert.ok(unnamed.includes("set a workbook name") && !unnamed.includes("Send test report"), "no workbook name: nothing to send");
    assert.ok(!unnamed.includes("-$0.00"));

    // ---- a tenant without the special lines: its ratios and tax note are simply absent
    for (const key of ["wages", "rent"]) await client.category.updateMany({ where: { businessId: made.id, key }, data: { key: null } });
    report = await buildLiveReport(llcDb, await llc(), MONTH);
    assert.deepEqual(report.ratioKeys, ["productPct"]);
    assert.equal(report.ratios.laborPct, null);
    await client.category.updateMany({ where: { businessId: made.id, key: "purchase" }, data: { key: null } });
    assert.deepEqual((await buildLiveReport(llcDb, await llc(), MONTH)).ratioKeys, []);
    assert.ok((await loadYear(llcDb, await llc(), "2026")).table.rows.every((r) => r.kind !== "ratio"));
    await client.category.updateMany({ where: { businessId: shop.id, key: "sales-tax" }, data: { key: null } });
    const noTax = await buildLiveReport(systemScope(shop.id).db, { ...(await client.business.findUniqueOrThrow({ where: { id: shop.id } })), salesTaxInRevenue: true }, MONTH);
    assert.equal(noTax.salesTaxInRevenue, false);
    await client.category.updateMany({ where: { businessId: shop.id, name: "Sales Tax" }, data: { key: "sales-tax" } });

    // ---- leaving BANK switches income rules off; NONE has no income lines
    const scopeOf = (businessId: string, role: "OWNER" | "ADMIN" | "VIEWER" = "OWNER") => tenantScope({ businessId, role });
    const saved = await scopeOf(made.id).settings.update({ incomeSource: "NONE" }, "owner");
    assert.deepEqual(saved, { ok: true, changed: ["incomeSource"] });
    const off = await client.rule.findFirstOrThrow({ where: { businessId: made.id, kind: "OTHER_INCOME" } });
    assert.equal(off.active, false);
    assert.equal((await setRuleActive(prismaClassifyStore(llcDb, made.id, "owner", "NONE"), off.id, true)).ok, false);
    report = await buildLiveReport(llcDb, await llc(), MONTH);
    assert.deepEqual([report.revenue.lines, report.revenue.grossRevenueCents], [[], 0]);
    assert.ok(!toCsv((await loadYear(llcDb, await llc(), "2026")).table).includes("Revenue"));
    assert.ok(!(await prismaClassifyStore(llcDb, made.id, "owner", "NONE").categories()).some((c) => c.treatment === "PNL_INCOME"));

    // ---- PERSONAL: income, spending by group, transfers below; no business wording anywhere
    const me = await client.business.findUniqueOrThrow({ where: { slug: "me" } });
    const meDb = systemScope(me.id).db;
    const group = await client.categoryGroup.create({ data: { businessId: me.id, name: "Home", sortOrder: 10 } });
    const rent = await client.category.create({ data: { businessId: me.id, name: "Groceries", treatment: "PNL_EXPENSE", section: "OPEX", groupId: group.id } });
    const pay = await client.category.findFirstOrThrow({ where: { businessId: me.id, key: "other-income" } });
    const meIds = await bankTxns(me.id, "me", [["EMPLOYER PAYROLL", -900_00], ["GROCER", 100_00]]);
    const meStore = prismaClassifyStore(meDb, me.id, "owner", "BANK");
    for (const [id, category] of [[meIds[0], pay.id], [meIds[1], rent.id]]) assert.ok((await classifyManually(meStore, { txnId: id, value: `cat:${category}`, always: false })).ok);
    report = await buildLiveReport(meDb, me, MONTH);
    assert.deepEqual([report.layout, report.revenue.grossRevenueCents, report.expenses.totalCents, report.netIncomeCents, report.ratioKeys, report.cashNotes], ["PERSONAL", 900_00, 100_00, 800_00, [], []]);
    assert.ok(report.expenses.groups.some((g) => g.name === "Home"));
    const BUSINESS_WORDS = /profit|p&amp;l|p&l|net income|gross revenue|sales|tax|tips|cash notes|ratio|clover|accountant|draft|lock/i;
    const visible = (html: string) => html.replace(/<details class="switcher">[\s\S]*?<\/details>/g, "").replace(/<[^>]+>/g, " ").replace(/Transactions/g, "");
    cookie = await createSessionToken("owner@example.test");
    for (const [file, params, query] of [
      ["t/[slug]/reports/page", {}, {}],
      ["t/[slug]/reports/[month]/page", { month: MONTH }, {}],
      ["t/[slug]/reports/year/page", {}, { year: "2026" }],
      ["t/[slug]/page", {}, {}],
    ] as const) {
      const text = visible(await render(file, { slug: "me", ...params }, query));
      assert.doesNotMatch(text, BUSINESS_WORDS, `${file}: ${BUSINESS_WORDS.exec(text)?.[0]}`);
      if (file !== "t/[slug]/reports/page") assert.match(text, /spending/i, file);
    }
    assert.doesNotMatch(await render("t/[slug]/reports/year/page", { slug: "me" }, { year: "2025" }), /NaN/, "a year of zeros still draws");
    const csv = toCsv((await loadYear(meDb, me, "2026")).table);
    assert.doesNotMatch(csv, BUSINESS_WORDS);
    for (const label of ["Income", "Total income", "Total spending", "Left over", "Transfers and savings"]) assert.ok(csv.includes(label), label);
    const settings = visible(await render("t/[slug]/settings/page", { slug: "me" }));
    assert.match(settings, /not available for a personal account/);
    for (const hidden of ["Workbook name", "Sales tax", "Clover connection"]) assert.ok(!settings.includes(hidden), hidden);
    assert.equal((await scopeOf(me.id).settings.update({ recipients: "a@example.test" }, "o")).ok, false);
    assert.equal((await scopeOf(me.id).settings.update({ incomeSource: "POS" }, "o")).ok, false);
    const nonePage = visible(await render("t/[slug]/reports/[month]/page", { slug: "me-none", month: MONTH }));
    assert.doesNotMatch(nonePage, /Total income|Left over/);

    // ---- settings: validation, roles, timezone lock
    const s = scopeOf(shop.id).settings;
    await assert.rejects(scopeOf(shop.id, "VIEWER").settings.update({ name: "x" }, "v"), /read-only/);
    for (const patch of [{ name: " " }, { recipients: "not-an-email" }, { workbookName: "Books TEST" }, { salesTaxWarnRate: "99" }, { timezone: "Nowhere" }, { autoSend: true }]) assert.equal((await s.update(patch, "o")).ok, false, JSON.stringify(patch));
    assert.deepEqual(await s.update({ recipients: "A@example.test, b@example.test", workbookName: "Shop Books", autoSend: true, salesTaxWarnRate: "8.5" }, "o"), { ok: true, changed: ["reportRecipients", "workbookName", "autoSend", "salesTaxWarnRateBps"] });
    assert.equal((await s.update({ timezone: "America/Chicago" }, "o")).ok, true, "no month is locked yet");
    await client.monthSnapshot.create({ data: { businessId: shop.id, month: "2026-01", status: "LOCKED", dataJson: {}, inputsHash: "h", lockedAt: new Date() } });
    assert.equal(await s.hasLockedMonth(), true);
    const locked = await s.update({ timezone: "America/Denver", name: "Renamed" }, "o");
    assert.ok(!locked.ok && /locked/.test(locked.error));
    const after = await s.get();
    assert.deepEqual([after.timezone, after.name], ["America/Chicago", "Test Shop"], "a refused save changes nothing");
    assert.equal((await s.update({ timezone: "America/Chicago", name: "Test Shop" }, "o")).ok, true);

    // ---- members: an owner always remains, and only an owner touches owners
    const members = scopeOf(shop.id).members;
    const of = async (userId: string) => (await client.membership.findFirstOrThrow({ where: { businessId: shop.id, userId } })).id;
    for (const attempt of [members.remove(await of(owner.id), "o"), members.setRole(await of(owner.id), "ADMIN", "o")]) await refused(attempt, /at least one owner/);
    const asAdmin = scopeOf(shop.id, "ADMIN").members;
    for (const attempt of [asAdmin.add("x@example.test", "OWNER", "a"), asAdmin.setRole(await of(admin.id), "OWNER", "a"), asAdmin.remove(await of(owner.id), "a")]) await refused(attempt, /Only an owner/);
    assert.equal(await client.user.findUnique({ where: { email: "x@example.test" } }), null, "a refused add creates no user");
    assert.deepEqual(await asAdmin.add(" New@Example.test ", "VIEWER", "a"), { ok: true });
    assert.ok(await client.user.findUnique({ where: { email: "new@example.test" } }));
    await refused(asAdmin.add("new@example.test", "VIEWER", "a"), /already a member/);
    await assert.rejects(scopeOf(shop.id, "VIEWER").members.add("y@example.test", "VIEWER", "v"), /read-only/);
    await refused(members.remove((await client.membership.findFirstOrThrow({ where: { businessId: other.id } })).id, "o"), /wasn't found/);
    assert.deepEqual(await members.add("second@example.test", "OWNER", "o"), { ok: true });
    assert.deepEqual(await members.setRole(await of(owner.id), "ADMIN", "o"), { ok: true }, "with a second owner the first can step down");
    await members.setRole(await of(owner.id), "OWNER", "o");

    // ---- the switcher lists this person's memberships and no others
    const listed = async (email: string, slug: string) => {
      cookie = await createSessionToken(email);
      const html = await render("t/[slug]/layout", { slug });
      const menu = /<ul class="switcher-menu">([\s\S]*?)<\/ul>/.exec(html)![1];
      return [...menu.matchAll(/href="\/(t\/[^"]+|tenants\/new)"/g)].map((m) => m[1]).sort();
    };
    const owned = (await client.membership.findMany({ where: { userId: owner.id }, include: { business: true } })).map((m) => `t/${m.business.slug}`);
    assert.deepEqual(await listed("owner@example.test", "shop"), [...owned, "tenants/new"].sort());
    assert.deepEqual(await listed("viewer@example.test", "shop"), ["t/shop"], "a viewer sees only theirs, and can't create");
    assert.deepEqual(await listed("stranger@example.test", "other-llc"), ["t/other-llc", "tenants/new"]);
    assert.deepEqual(await listed("admin@example.test", "shop"), ["t/shop", "tenants/new"], "platform admin is no membership");

    // ---- Clover connector from settings
    const { saveCloverConnector, testCloverConnector } = await import("../src/lib/clover/connector-settings");
    const fetchWith = (status: number) => (async () => new Response(JSON.stringify({ name: "Fake Merchant" }), { status })) as unknown as typeof fetch;
    const pos = await client.business.findUniqueOrThrow({ where: { slug: "blank-pos" } });
    const posDb = systemScope(pos.id).db;
    const connector = () => client.connector.findFirst({ where: { businessId: pos.id } });
    const creds = { merchantId: "NEWMERCHANT", token: "secret-token-value" };
    assert.equal((await testCloverConnector(posDb, pos.id, creds, { fetchImpl: fetchWith(200) })).ok, true);
    assert.equal(await connector(), null, "testing saves nothing");
    assert.equal((await saveCloverConnector(posDb, pos.id, creds, "o", { fetchImpl: fetchWith(401) })).ok, false);
    assert.equal(await connector(), null, "a refused token is not saved");
    assert.equal((await saveCloverConnector(posDb, pos.id, creds, "o", { fetchImpl: fetchWith(200) })).ok, true);
    const row = (await connector())!;
    assert.deepEqual([row.externalId, row.externalName, row.status], ["NEWMERCHANT", "Fake Merchant", "OK"]);
    assert.ok(!row.credentialsEnc.includes("secret-token"));
    assert.equal((await testCloverConnector(posDb, pos.id, { merchantId: "NEWMERCHANT", token: "" }, { fetchImpl: fetchWith(200) })).ok, true, "a blank box means the saved token");
    assert.equal((await testCloverConnector(posDb, pos.id, { merchantId: "OTHERMERCHANT", token: "" }, { fetchImpl: fetchWith(200) })).ok, false, "but only for its own merchant");
    cookie = await createSessionToken("owner@example.test");
    assert.ok(!(await render("t/[slug]/settings/page", { slug: "blank-pos" })).includes("secret-token"));
    assert.ok(!JSON.stringify(await client.auditLog.findMany()).includes("secret-token"));
  } finally {
    await h.close();
  }
  console.log("ok  tenant admin: create and copy, system categories, income rules, report variants, settings, members, switcher, connector");
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
