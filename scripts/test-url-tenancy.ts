// Tenancy by URL: old /admin links, where "/" goes, what survives a bank's OAuth return, and that an action submitted with
// one tenant's slug cannot write to another. Throwaway database; nothing is sent anywhere.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import Module from "node:module";
import { clearLink, parseLink, readRawLink, saveLink } from "../src/components/plaid-storage";
import { homeTenantSlug, LAST_TENANT_COOKIE } from "../src/lib/system/home";
import { appUrl, tenantPath } from "../src/lib/paths";
import { safeReturnTo } from "../src/lib/review/gate";
import { SESSION_COOKIE, createSessionToken } from "../src/lib/session";
import { tenantHarness, type SeededTenant } from "./lib/tenant-harness";

const cookieJar = new Map<string, string>();
const jar = {
  get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
  set: (name: string, value: string) => void cookieJar.set(name, value),
  delete: (name: string) => void cookieJar.delete(name),
};
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) =>
  request === "next/headers" ? { cookies: async () => jar } : request === "next/cache" ? { revalidatePath: () => {} } : load(request, ...rest);

/** Where a redirect() or notFound() thrown by `fn` goes; null if it threw neither. */
async function outcome(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? "";
    if (digest.startsWith("NEXT_REDIRECT")) return digest.split(";")[2];
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return "404";
    throw e;
  }
}

async function redirects() {
  (globalThis as unknown as { AsyncLocalStorage: unknown }).AsyncLocalStorage = AsyncLocalStorage; // Next's runtime sets this; its test helper expects it
  const { unstable_getResponseFromNextConfig } = await import("next/experimental/testing/server");
  const { default: nextConfig } = await import("../next.config");
  const at = async (path: string) => {
    const res = await unstable_getResponseFromNextConfig({ url: `https://app.example.test${path}`, nextConfig });
    const to = res.headers.get("location");
    return to ? [res.status, to.replace("https://app.example.test", "")] : null;
  };
  assert.deepEqual(await at("/admin"), [307, "/t/shop"]);
  assert.deepEqual(await at("/admin/review?month=2026-03"), [307, "/t/shop/review?month=2026-03"]);
  assert.deepEqual(await at("/admin/reports/2026-03/lock"), [307, "/t/shop/reports/2026-03/lock"]);
  assert.deepEqual(await at("/admin/connect-bank"), [307, "/t/shop/connections"]);
  assert.equal(await at("/api/admin/apply-rules"), null, "the cron-secret API keeps its address");
  assert.equal(await at("/t/shop"), null);
}

/** The bank sends the browser to one global URL: the tab's saved link is what brings the tenant and Item back. */
function oauthStorage() {
  const store = new Map<string, string>();
  (globalThis as unknown as { sessionStorage: unknown }).sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  saveLink({ token: "link-1", slug: "other-llc", mode: "reconnect", itemId: "item-1" });
  assert.deepEqual(parseLink(readRawLink()), { token: "link-1", slug: "other-llc", mode: "reconnect", itemId: "item-1" });
  assert.equal(tenantPath(parseLink(readRawLink())!.slug, "/connections"), "/t/other-llc/connections");
  saveLink({ token: "link-2", slug: "shop", mode: "connect" });
  assert.deepEqual(parseLink(readRawLink()), { token: "link-2", slug: "shop", mode: "connect" });
  clearLink();
  assert.equal(parseLink(readRawLink()), null);
  // without a usable slug there is no tenant to finish for
  assert.equal(parseLink(JSON.stringify({ token: "t", mode: "connect" })), null);
  assert.equal(parseLink(JSON.stringify({ token: "t", mode: "connect", slug: "../../api/admin" })), null);
}

function links() {
  const base = "/t/shop";
  const to = (v: string) => safeReturnTo(v, base, "fallback");
  for (const ok of ["/t/shop", "/t/shop/review?month=2026-03", "/t/shop?x=1"]) assert.equal(to(ok), ok);
  for (const bad of ["/t/other-llc/review", "/t/shop-two", "/t/shop/../other-llc/review", "/t/shop/%2e%2e/other-llc", "/admin", "//evil.example", "https://evil.example/t/shop", "/t/shop\\..\\x", ""]) {
    assert.equal(to(bad), "fallback", bad);
  }
  process.env.APP_URL = "https://app.example.test/";
  assert.equal(appUrl(tenantPath("shop", "/review?month=2026-03")), "https://app.example.test/t/shop/review?month=2026-03");
}

async function main() {
  process.env.AUTH_SECRET = "a".repeat(40);
  for (const k of Object.keys(process.env)) if (/^(PLAID_|CLOVER_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL)/.test(k)) delete process.env[k];
  await redirects();
  oauthStorage();
  links();

  const h = await tenantHarness();
  const { client, shop, other } = h;
  try {
    const user = async (email: string, memberships: [SeededTenant, number][]) => {
      const u = await client.user.create({ data: { email } });
      for (const [t, at] of memberships) await client.membership.create({ data: { userId: u.id, businessId: t.id, role: "ADMIN", createdAt: new Date(Date.UTC(2026, 0, at)) } });
      return u;
    };
    const both = await user("both@example.test", [[shop, 1], [other, 2]]);
    const nobody = await user("nobody@example.test", []);

    // ---- "/": the remembered tenant if it is still theirs, else their first membership
    assert.equal(await homeTenantSlug(client, both.id, undefined), "shop");
    assert.equal(await homeTenantSlug(client, both.id, "other-llc"), "other-llc");
    assert.equal(await homeTenantSlug(client, both.id, "no-such-tenant"), "shop");
    assert.equal(await homeTenantSlug(client, nobody.id, "shop"), null, "a remembered slug grants nothing");
    const { default: Home } = await import("../src/app/page");
    const signIn = async (email: string) => void cookieJar.set(SESSION_COOKIE, await createSessionToken(email));
    await signIn("both@example.test");
    assert.equal(await outcome(Home), "/t/shop");
    cookieJar.set(LAST_TENANT_COOKIE, "other-llc");
    assert.equal(await outcome(Home), "/t/other-llc");
    await signIn("nobody@example.test");
    assert.equal(await outcome(Home), "/no-access");
    cookieJar.delete(SESSION_COOKIE);
    assert.equal(await outcome(Home), "/login");

    // the proxy remembers the tenant being looked at
    const { proxy } = await import("../src/proxy");
    const { NextRequest } = await import("next/server");
    const visit = async (path: string) =>
      (await proxy(new NextRequest(`http://localhost${path}`, { headers: { cookie: `${SESSION_COOKIE}=${await createSessionToken("both@example.test", Date.now(), undefined, both.id)}` } }))).cookies.get(LAST_TENANT_COOKIE)?.value;
    assert.equal(await visit("/t/other-llc/review"), "other-llc");
    assert.equal(await visit("/plaid/oauth"), undefined);

    // ---- an action submitted with tenant A's slug cannot write to B, even by someone who is an admin of both
    await signIn("both@example.test");
    cookieJar.set(LAST_TENANT_COOKIE, "other-llc"); // whatever was last looked at, the bound slug decides
    await client.rule.updateMany({ data: { confirmed: false } });
    const rows = async (businessId: string) =>
      JSON.stringify(
        await Promise.all([
          client.business.findUnique({ where: { id: businessId } }),
          client.bankAccount.findMany({ where: { businessId }, orderBy: { id: "asc" } }),
          client.bankTransaction.findMany({ where: { businessId }, orderBy: { id: "asc" } }),
          client.category.findMany({ where: { businessId }, orderBy: { id: "asc" } }),
          client.categoryGroup.findMany({ where: { businessId }, orderBy: { id: "asc" } }),
          client.rule.findMany({ where: { businessId }, orderBy: { id: "asc" } }),
          client.monthSnapshot.count({ where: { businessId } }),
        ]),
      );
    const mine = (await client.category.create({ data: { businessId: shop.id, name: "Mine to merge", treatment: "PNL_EXPENSE", groupId: shop.groupId, sortOrder: 999, section: (await client.category.findUniqueOrThrow({ where: { id: shop.categoryId } })).section } })).id;

    const review = await import("../src/app/t/[slug]/review/actions");
    const rules = await import("../src/app/t/[slug]/rules/actions");
    const cats = await import("../src/app/t/[slug]/rules/category-actions");
    const connections = await import("../src/app/t/[slug]/connections/actions");
    type Action = (slug: string, form: FormData) => Promise<void>;
    // each form is full of the OTHER tenant's ids
    const attempts: [string, Action, Record<string, string>][] = [
      ["setAccountIncluded", connections.setAccountIncluded, { accountId: other.accountId, included: "false" }],
      ["classify their transaction", review.classifyAction, { txnId: other.txnIds[1], choice: `cat:${other.categoryId}` }],
      ["classify mine into their category", review.classifyAction, { txnId: shop.txnIds[1], choice: `cat:${other.categoryId}`, always: "1" }],
      ["confirmRule", rules.confirmRuleAction, { ruleId: other.ruleId }],
      ["changeRule", rules.changeRuleAction, { ruleId: other.ruleId, choice: `cat:${other.categoryId}` }],
      ["changeRule to their category", rules.changeRuleAction, { ruleId: shop.ruleId, choice: `cat:${other.categoryId}` }],
      ["setRuleActive", rules.setRuleActiveAction, { ruleId: other.ruleId, active: "0" }],
      ["label with their category", rules.labelRecipientAction, { name: "Pat Doe", label: "VENDOR", category: other.categoryId }],
      ["addCategory into their group", cats.addCategoryAction, { name: "Sneaky", treatment: "PNL_EXPENSE", groupId: other.groupId }],
      ["renameCategory", cats.renameCategoryAction, { id: other.categoryId, name: "Renamed" }],
      ["moveCategory", cats.moveCategoryAction, { id: other.categoryId, groupId: "" }],
      ["moveCategory into their group", cats.moveCategoryAction, { id: mine, groupId: other.groupId }],
      ["reorderCategory", cats.reorderCategoryAction, { id: other.categoryId, dir: "down" }],
      ["showWhenZero", cats.showWhenZeroAction, { id: other.categoryId, value: "0" }],
      ["quickPick", cats.quickPickAction, { id: other.categoryId, op: "add" }],
      ["archiveCategory", cats.archiveCategoryAction, { id: other.categoryId }],
      ["restoreCategory", cats.restoreCategoryAction, { id: other.categoryId }],
      ["merge theirs", cats.mergeCategoryAction, { fromId: other.categoryId, toId: mine }],
      ["merge mine into theirs", cats.mergeCategoryAction, { fromId: mine, toId: other.categoryId }],
      ["renameGroup", cats.renameGroupAction, { id: other.groupId, name: "Renamed" }],
      ["reorderGroup", cats.reorderGroupAction, { id: other.groupId, dir: "down" }],
    ];
    const form = (fields: Record<string, string>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries({ returnTo: "/t/other-llc/rules", ...fields })) f.set(k, v);
      return f;
    };
    const theirs = await rows(other.id);
    console.error = () => {};
    for (const [name, action, fields] of attempts) {
      const to = await outcome(() => action("shop", form(fields))).catch(() => "threw");
      assert.equal(await rows(other.id), theirs, `${name}: wrote to the other tenant`);
      assert.ok(!to || to === "threw" || to.startsWith("/t/shop/"), `${name}: redirected to ${to}`);
      const foreign = [other.categoryId, other.groupId];
      assert.equal(await client.bankTransaction.count({ where: { businessId: shop.id, categoryId: { in: foreign } } }), 0, `${name}: their category on my transaction`);
      assert.equal(await client.rule.count({ where: { businessId: shop.id, categoryId: { in: foreign } } }), 0, `${name}: their category on my rule`);
      assert.equal(await client.category.count({ where: { businessId: shop.id, groupId: other.groupId } }), 0, `${name}: their group on my category`);
    }
    // and the same forms do work on their own tenant's URL, so the refusals above came from the slug
    assert.match((await outcome(() => cats.renameCategoryAction("other-llc", form({ id: other.categoryId, name: "Renamed" }))))!, /^\/t\/other-llc\/rules\?notice=/);
    assert.notEqual(await rows(other.id), theirs);
  } finally {
    await h.close();
  }
  console.log("ok  url tenancy: old links, home, OAuth return, no writes across tenants");
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
