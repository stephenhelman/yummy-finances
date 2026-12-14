// Two tenants in one database: tenant resolution, --tenant, and proof that work done for one never touches the other.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claimLock, releaseLock } from "../src/lib/system/job-lock";
import { passcodeStore } from "../src/lib/system/passcode-db";
import { buildLiveReport } from "../src/lib/report/load";
import { loadMonthRevenue } from "../src/lib/revenue-db";
import { addCategory, moveToGroup, renameCategory } from "../src/lib/review/category-admin";
import { loadCategoryOptions, prismaClassifyStore } from "../src/lib/review/prisma-store";
import { loadRuleViews, loadTxnViews, reviewBadgeCount } from "../src/lib/review/queries";
import { applyRules } from "../src/lib/rules/apply";
import { prismaRulesStore } from "../src/lib/rules/prisma-store";
import { lockMonth } from "../src/lib/snapshots";
import { systemScope } from "../src/lib/system/scope";
import { UnknownTenantError, findShopTenant, getShopTenant, getTenant, listTenants } from "../src/lib/tenant";
import { parseTenantArg, requireShopArg, scriptTenant } from "./lib/tenant-arg";
import { MONTH, tenantHarness } from "./lib/tenant-harness";

// ---- --tenant parsing
function arguments_() {
  assert.deepEqual(parseTenantArg([]), { slug: "shop", explicit: false });
  assert.deepEqual(parseTenantArg(["--apply", "--tenant", "other-llc"]), { slug: "other-llc", explicit: true });
  assert.deepEqual(parseTenantArg(["--tenant=shop"]), { slug: "shop", explicit: true });
  for (const bad of [["--tenant"], ["--tenant="], ["--tenant", "--apply"], ["--tenant", "a", "--tenant", "b"]]) {
    assert.throws(() => parseTenantArg(bad), /Usage: --tenant/, bad.join(" "));
  }
  assert.equal(requireShopArg([], "x").slug, "shop");
  assert.throws(() => requireShopArg(["--tenant", "other-llc"], "env credentials"), /REFUSED.*env credentials/);
}

// ---- static: no code picks "the first business", and every script says which tenant it works on
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "generated" || e.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) ? [path] : [];
  });
}

function staticScans() {
  const firstBusiness = /business\s*\.\s*(findFirst|findFirstOrThrow|findMany)\b/;
  const offenders = ["src", "scripts", "prisma"].flatMap(sources).filter((f) => f !== join("src", "lib", "tenant.ts") && firstBusiness.test(readFileSync(f, "utf8")));
  assert.deepEqual(offenders, [], "choose a tenant through src/lib/tenant.ts");

  // the rehearsal rewrites rows in raw SQL, which no client-side scoping would catch: each statement names the tenant
  for (const f of ["rehearse-release.ts"]) {
    const statements = [...readFileSync(join("scripts", f), "utf8").matchAll(/\$(?:executeRaw|queryRaw)(?:Unsafe)?(?:<[^`]*>)?\(?`([^`]*)`/g)].map((m) => m[1]);
    assert.ok(statements.length >= 7, `${f}: raw statements found`);
    assert.deepEqual(statements.filter((sql) => !/"businessId"/.test(sql)), [], `${f}: raw SQL without a tenant filter`);
  }

  // scripts that deliberately do not take --tenant
  const exempt = new Set([
    "rehearse-rotation.ts", // re-encrypts every tenant's tokens: the key is shared
    "plaid-sandbox-oauth.ts", // no database
    "mask-statement.ts", // no database: reads one PDF
    "check-statement.ts", // no database: reads PDFs
    "predeploy-check.ts", // checks the database as a whole
  ]);
  const missing = readdirSync("scripts")
    .filter((f) => f.endsWith(".ts") && !f.startsWith("test-") && !exempt.has(f))
    .filter((f) => !/\b(scriptTenant|probeClient|parseTenantArg)\(/.test(readFileSync(join("scripts", f), "utf8")));
  assert.deepEqual(missing, [], "these scripts take no --tenant");
}

async function main() {
  arguments_();
  staticScans();

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const of = (t: { id: string }) => systemScope(t.id, client).db; // every shared function runs on its tenant's own client
  const rowsOf = (businessId: string) => client.bankTransaction.findMany({ where: { businessId }, orderBy: { plaidTransactionId: "asc" } });
  try {
    // ---- resolution
    assert.deepEqual((await listTenants(client)).map((t) => [t.slug, t.id]), [["other-llc", other.id], ["shop", shop.id]]);
    assert.equal((await getShopTenant(client)).id, shop.id);
    assert.equal((await findShopTenant(client))!.id, shop.id);
    assert.equal((await getTenant(client, "other-llc")).id, other.id);
    await assert.rejects(getTenant(client, "nope"), (e: unknown) => e instanceof UnknownTenantError && /other-llc, shop/.test(e.message));
    const log = console.log;
    const said: string[] = [];
    console.log = (m: string) => void said.push(m);
    try {
      assert.equal((await scriptTenant(client, { argv: [] })).id, shop.id);
      assert.equal((await scriptTenant(client, { argv: ["--tenant", "other-llc"] })).id, other.id);
      await assert.rejects(scriptTenant(client, { argv: ["--tenant", "other-llc"], shopOnly: "x" }), /REFUSED/);
    } finally {
      console.log = log;
    }
    assert.match(said[0], /No --tenant given, so using the shop/);
    assert.doesNotMatch(said[1], /No --tenant/);

    // ---- applying one tenant's rules leaves the other's rows exactly as they were
    const untouched = await rowsOf(other.id);
    const applied = await applyRules(prismaRulesStore(client, shop.id), { all: true });
    assert.equal(applied.considered, 2);
    assert.deepEqual(await rowsOf(other.id), untouched);
    const mine = await rowsOf(shop.id);
    assert.equal(mine[0].ruleId, shop.ruleId);
    assert.equal(mine[0].categoryId, shop.categoryId);
    // naming the other tenant's rows changes nothing, whether by id or by Plaid id
    await prismaRulesStore(of(other), other.id).writePatch(shop.txnIds, { kind: null, categoryId: null, categorySource: "NONE", ruleId: null, pairId: null, reviewStatus: "NEEDS_REVIEW", confirmed: false, normalizedMerchant: null });
    assert.deepEqual(await rowsOf(shop.id), mine);
    assert.equal((await applyRules(prismaRulesStore(of(other), other.id), { plaidTransactionIds: ["txn-shop-0"] })).considered, 0);
    await applyRules(prismaRulesStore(of(other), other.id), { all: true });
    assert.deepEqual(await rowsOf(shop.id), mine);

    // ---- reads return only the asking tenant's data
    for (const [t, not] of [[shop, other], [other, shop]]) {
      assert.deepEqual((await loadTxnViews(of(t), t.id)).map((v) => v.id).sort(), [...t.txnIds].sort());
      const categories = new Set((await loadCategoryOptions(of(t), t.id)).map((c) => c.id));
      assert.ok(categories.has(t.categoryId) && !categories.has(not.categoryId));
      assert.deepEqual((await loadRuleViews(of(t), t.id)).map((r) => r.id), [t.ruleId]);
      assert.equal(await reviewBadgeCount(of(t), t.id), 1);
      const revenue = await loadMonthRevenue(of(t), { businessId: t.id, timezone: "America/Denver", month: MONTH });
      assert.equal(revenue.grossSales.total, t.cloverCents);
      const report = JSON.stringify(await buildLiveReport(of(t), { id: t.id, timezone: "America/Denver", salesTaxInRevenue: false }, MONTH));
      assert.ok(report.includes(String(t.cloverCents)), "own revenue is in the report");
      assert.ok(!report.includes(String(not.cloverCents)) && !report.includes(not.categoryId), "nothing of the other tenant's");
    }

    // ---- the review screens' store, handed the other tenant's ids
    const store = prismaClassifyStore(of(other), other.id, "test");
    assert.equal(await store.getTxn(shop.txnIds[0]), null);
    assert.equal(await store.getRule(shop.ruleId), null);
    await assert.rejects(store.setTxnState(shop.txnIds[0], { kind: null, categoryId: null, categorySource: "MANUAL", ruleId: null, pairId: null, reviewStatus: "REVIEWED", confirmed: true }), /not found/);
    assert.equal((await renameCategory(of(other), other.id, "test", shop.categoryId, "Taken over")).ok, false);
    assert.equal((await moveToGroup(of(other), other.id, "test", other.categoryId, shop.groupId)).ok, false);
    assert.equal((await addCategory(of(other), other.id, "test", { name: "Sneaky", groupId: shop.groupId, treatment: "PNL_EXPENSE", nonPlKind: null })).ok, false);
    assert.deepEqual(await rowsOf(shop.id), mine);

    // ---- the same month and the same job name are separate per tenant
    const a = await lockMonth(of(shop), { businessId: shop.id, month: MONTH, data: { who: "shop" }, inputsHash: "a" });
    const b = await lockMonth(of(other), { businessId: other.id, month: MONTH, data: { who: "other" }, inputsHash: "b" });
    assert.ok(a.created && b.created);
    assert.deepEqual(b.snapshot.dataJson, { who: "other" });
    assert.equal(await claimLock(shop.id, "sync", "10 minutes"), true);
    assert.equal(await claimLock(shop.id, "sync", "10 minutes"), false);
    assert.equal(await claimLock(other.id, "sync", "10 minutes"), true);
    await releaseLock(other.id, "sync");
    assert.equal(await claimLock(shop.id, "sync", "10 minutes"), false, "releasing one tenant's lock keeps the other's");

    // ---- signing in is not about a tenant
    await passcodeStore.record("failed", "203.0.113.1");
    assert.equal((await client.auditLog.findFirstOrThrow({ where: { action: "login_passcode_failed" } })).businessId, null);
  } finally {
    await h.close();
  }
  console.log("tenant tests passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
