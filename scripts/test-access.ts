// Membership and roles, against a throwaway database built from the real migrations. Every page, server action and route
// handler under src/app is listed below with the access it needs; one that isn't listed fails this test, and each listed one
// is called for real to prove it refuses who it should.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import Module from "node:module";
import { join } from "node:path";
import type { MembershipRole } from "../src/generated/prisma/client";
import { FALLBACK_ACTION, bootstrapComplete, canSignIn, resolveAccess, upgradedSession, type Who } from "../src/lib/access";
import { SESSION_COOKIE, createSessionToken, verifySessionToken } from "../src/lib/session";
import { listTenants } from "../src/lib/tenant";
import { tenantHarness } from "./lib/tenant-harness";

// ---- the request's cookie, and cache revalidation, which only exist inside Next
let cookie: string | undefined;
const jar = {
  get: (name: string) => (name === SESSION_COOKIE && cookie ? { name, value: cookie } : undefined),
  set: (_name: string, value: string) => void (cookie = value),
  delete: () => void (cookie = undefined),
};
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) =>
  request === "next/headers" ? { cookies: async () => jar } : request === "next/cache" ? { revalidatePath: () => {} } : load(request, ...rest);

// "public": no session needed. "cron": CRON_SECRET only. Otherwise the lowest role that may use it.
type Need = "public" | "cron" | Extract<MembershipRole, "VIEWER" | "ADMIN">;

const SURFACE: Record<string, Need> = {
  "page.tsx": "public",
  "login/page.tsx": "public",
  "login/page.tsx#sendLink": "public",
  "auth/verify/page.tsx": "public",
  "no-access/page.tsx": "public",
  "admin/connect-bank/page.tsx": "public", // only redirects
  "admin/layout.tsx": "VIEWER",
  "admin/page.tsx": "VIEWER",
  "admin/connections/page.tsx": "VIEWER",
  "admin/transactions/page.tsx": "VIEWER",
  "admin/review/page.tsx": "VIEWER",
  "admin/rules/page.tsx": "VIEWER",
  "admin/reports/page.tsx": "VIEWER",
  "admin/reports/[month]/page.tsx": "VIEWER",
  "admin/reports/year/page.tsx": "VIEWER",
  "admin/reports/year/csv/route.ts#GET": "VIEWER",
  "admin/reports/[month]/lock/page.tsx": "ADMIN",
  "admin/reports/file-past/page.tsx": "ADMIN",
  "plaid/oauth/page.tsx": "ADMIN",
  "admin/connections/actions.ts#setAccountIncluded": "ADMIN",
  "admin/reports/actions.ts#setSalesTaxInRevenueAction": "ADMIN",
  "admin/reports/close-actions.ts#lockAndSendAction": "ADMIN",
  "admin/reports/close-actions.ts#resendAction": "ADMIN",
  "admin/reports/close-actions.ts#sendTestAction": "ADMIN",
  "admin/reports/close-actions.ts#fileMonthsAction": "ADMIN",
  "admin/review/actions.ts#classifyAction": "ADMIN",
  "admin/review/actions.ts#undoAction": "ADMIN",
  "admin/rules/actions.ts#confirmRuleAction": "ADMIN",
  "admin/rules/actions.ts#changeRuleAction": "ADMIN",
  "admin/rules/actions.ts#setRuleActiveAction": "ADMIN",
  "admin/rules/actions.ts#labelRecipientAction": "ADMIN",
  ...Object.fromEntries(
    ["addCategory", "renameCategory", "moveCategory", "reorderCategory", "showWhenZero", "quickPick", "archiveCategory", "restoreCategory", "mergeCategory", "addGroup", "renameGroup", "reorderGroup"]
      .map((n) => [`admin/rules/category-actions.ts#${n}Action`, "ADMIN" as const]),
  ),
  "api/plaid/exchange/route.ts#POST": "ADMIN",
  "api/plaid/health/route.ts#POST": "ADMIN",
  "api/plaid/link-token/route.ts#POST": "ADMIN",
  "api/plaid/link-token/route.ts#DELETE": "ADMIN",
  "api/plaid/link-token/update/route.ts#POST": "ADMIN",
  "api/plaid/reconnect/route.ts#POST": "ADMIN",
  "api/sync-now/route.ts#POST": "ADMIN",
  "api/auth/logout/route.ts#POST": "public",
  "api/auth/passcode/route.ts#POST": "public",
  "api/auth/verify/route.ts#POST": "public",
  "api/admin/apply-rules/route.ts#POST": "cron",
  "api/admin/backfill-clover/route.ts#POST": "cron",
  "api/admin/bootstrap-tenants/route.ts#POST": "cron",
  "api/admin/rotate-tokens/route.ts#POST": "cron",
  "api/cron/monthly-close/route.ts#GET": "cron",
  "api/cron/monthly-close/route.ts#POST": "cron",
  "api/cron/review-nudge/route.ts#POST": "cron",
  "api/cron/review-nudge/route.ts#GET": "cron",
  "api/preflight/route.ts#GET": "cron",
};

const APP = join("src", "app");

/** Every entry point on disk: pages and layouts, route methods, and server actions (whole files or inline). */
function entryPoints(dir = APP): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return entryPoints(path);
    if (!/\.tsx?$/.test(e.name)) return [];
    const file = path.slice(APP.length + 1);
    const src = readFileSync(path, "utf8");
    const found: string[] = [];
    if (e.name === "route.ts") {
      for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)) found.push(`${file}#${m[1]}`);
    } else if (/^\s*["']use server["']/.test(src)) {
      for (const m of src.matchAll(/export\s+(?:async\s+function|const)\s+(\w+)/g)) found.push(`${file}#${m[1]}`);
    } else {
      for (const m of src.matchAll(/function\s+(\w+)\s*\([^)]*\)[^{]*\{\s*["']use server["']/g)) found.push(`${file}#${m[1]}`);
      // the root layout has no data of its own
      if (e.name === "page.tsx" || (e.name === "layout.tsx" && file !== "layout.tsx")) found.push(file);
    }
    return found;
  });
}

type Outcome = "login" | "no-access" | "read-only" | "403" | "through";

/** Calls an entry point with the current cookie and says whether the gate stopped it. */
async function call(key: string): Promise<Outcome> {
  const [file, name] = key.split("#");
  const mod = (await import(`../src/app/${file}`)) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  try {
    if (file.endsWith("route.ts")) {
      const method = name!;
      const res = (await mod[method](new Request("http://localhost/x", { method, headers: { origin: "http://localhost" }, ...(method === "GET" ? {} : { body: "{}" }) }))) as Response;
      return res.status === 403 && ((await res.json()) as { error: string }).error === "forbidden" ? "403" : "through";
    }
    if (name) {
      const form = new FormData();
      form.set("value", "1");
      form.set("month", "2026-03");
      await mod[name](form);
    } else {
      await mod.default({ children: null, params: Promise.resolve({ month: "2026-03" }), searchParams: Promise.resolve({}) });
    }
    return "through";
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? "";
    if (!digest.startsWith("NEXT_REDIRECT")) return "through"; // it got past the gate and failed on the empty request
    const to = digest.split(";")[2];
    return to === "/login" ? "login" : to === "/no-access" ? "no-access" : to === "/no-access?reason=role" ? "read-only" : "through";
  }
}

const ADMIN = "admin@example.test";
const OWNER = "owner@example.test";
const VIEWER = "viewer@example.test";
const OUTSIDER = "outsider@example.test"; // a member of the other tenant only
const LISTED = "listed@example.test"; // in the allowlist, no User row

async function main() {
  const found = entryPoints().sort();
  assert.deepEqual(found.filter((k) => !(k in SURFACE)), [], "new entry points: add each to SURFACE with the access it needs");
  assert.deepEqual(Object.keys(SURFACE).filter((k) => !found.includes(k)), [], "listed in SURFACE but gone");

  process.env.AUTH_SECRET = "a".repeat(40);
  process.env.CRON_SECRET = "c".repeat(32);
  process.env.ADMIN_USER_EMAILS = [ADMIN, OWNER, LISTED].join(",");
  process.env.LOGIN_PASSCODE = "p".repeat(24);
  for (const k of Object.keys(process.env)) if (/^(PLAID_|CLOVER_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL)/.test(k)) delete process.env[k];
  console.error = () => {}; // routes log their failures; the ones that get past the gate are expected to fail

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const tenant = { id: shop.id, slug: "shop" };
  const allowed = [ADMIN, OWNER, LISTED];
  const access = (who: Who, min: MembershipRole = "ADMIN", on = tenant) => resolveAccess(client, who, on, min, allowed);
  const kind = async (...args: Parameters<typeof access>) => (await access(...args)).kind;
  const fallbacks = () => client.auditLog.count({ where: { action: FALLBACK_ACTION } });
  const passcode: Who = { email: "", via: "passcode" };
  const signIn = async (email: string, via?: "passcode") => void (cookie = await createSessionToken(email, Date.now(), via));

  try {
    // ---- fallback, while the User table is empty
    assert.equal(await bootstrapComplete(client), false);
    const first = await access({ email: LISTED });
    assert.deepEqual(first.kind === "ok" && [first.member.role, first.member.fallback, first.member.actor], ["OWNER", true, LISTED]);
    assert.equal(await kind({ email: LISTED }), "ok");
    assert.equal(await fallbacks(), 1, "logged, and not once per check");
    assert.equal(await kind(passcode), "ok");
    assert.equal(await fallbacks(), 2);
    assert.equal(await kind({ email: "stranger@example.test" }), "signed-out", "not in the allowlist");
    assert.equal(await kind({ email: LISTED }, "ADMIN", { id: other.id, slug: "other-llc" }), "signed-out", "the fallback is for the shop only");
    assert.equal(await canSignIn(client, LISTED, allowed), true);
    assert.equal(await canSignIn(client, "stranger@example.test", allowed), false);

    // ---- one bootstrap user only: still on, for addresses without a User row
    const admin = await client.user.create({ data: { email: ADMIN, isPlatformAdmin: true } });
    assert.equal(await bootstrapComplete(client), false);
    assert.equal(await kind({ email: LISTED }), "ok");
    // a User row ends the fallback for that person, and platform admin grants nothing on its own
    assert.equal(await kind({ email: ADMIN }), "no-access");
    assert.equal(await kind({ email: ADMIN }, "VIEWER"), "no-access");
    assert.equal(await kind(passcode, "VIEWER"), "no-access");
    await signIn(ADMIN);
    for (const [key, need] of Object.entries(SURFACE)) {
      if (need === "public" || need === "cron") continue;
      assert.equal(await call(key), key.endsWith("route.ts#" + key.split("#")[1]) ? "403" : "no-access", `platform admin without membership: ${key}`);
    }

    // ---- both bootstrap users: the fallback switches itself off
    const owner = await client.user.create({ data: { email: OWNER } });
    await client.membership.create({ data: { userId: owner.id, businessId: shop.id, role: "OWNER" } });
    await client.membership.create({ data: { userId: admin.id, businessId: shop.id, role: "ADMIN" } });
    assert.equal(await bootstrapComplete(client), true);
    const before = await fallbacks();
    assert.equal(await kind({ email: LISTED }, "VIEWER"), "signed-out");
    assert.equal(await canSignIn(client, LISTED, allowed), false);
    assert.equal(await fallbacks(), before);

    // ---- members
    const viewer = await client.user.create({ data: { email: VIEWER } });
    await client.membership.create({ data: { userId: viewer.id, businessId: shop.id, role: "VIEWER" } });
    const outsider = await client.user.create({ data: { email: OUTSIDER } });
    await client.membership.create({ data: { userId: outsider.id, businessId: other.id, role: "OWNER" } });
    assert.equal(await canSignIn(client, VIEWER, allowed), true, "a member signs in without being in ADMIN_USER_EMAILS");
    assert.equal(await kind({ email: VIEWER }, "VIEWER"), "ok");
    assert.equal(await kind({ email: VIEWER }, "ADMIN"), "low-role");
    assert.equal(await kind({ email: OUTSIDER }, "VIEWER"), "no-access");
    const asPasscode = await access(passcode);
    assert.deepEqual(asPasscode.kind === "ok" && [asPasscode.member.userId, asPasscode.member.actor, asPasscode.member.email], [admin.id, "passcode", null]);
    assert.equal(await kind({ email: ADMIN, uid: viewer.id }, "ADMIN"), "low-role", "the id in the session wins over the address");
    assert.equal(await kind({ email: OWNER, uid: "gone" }, "VIEWER"), "signed-out");

    // ---- every page, action and route, by who is asking. Refusals must change nothing.
    const snapshot = async () =>
      JSON.stringify([
        await listTenants(client),
        await client.bankTransaction.findMany({ orderBy: { id: "asc" } }),
        await client.category.findMany({ orderBy: { id: "asc" } }),
        await client.categoryGroup.findMany({ orderBy: { id: "asc" } }),
        await client.rule.findMany({ orderBy: { id: "asc" } }),
        await client.jobRun.count(), await client.auditLog.count(), await client.monthSnapshot.count(),
      ]);
    const gated = Object.entries(SURFACE).filter(([, need]) => need !== "public" && need !== "cron") as [string, "VIEWER" | "ADMIN"][];
    const api = (key: string) => /route\.ts#/.test(key);
    const untouched = await snapshot();
    cookie = undefined;
    for (const [key] of gated) assert.equal(await call(key), "login", `signed out: ${key}`);
    await signIn(OUTSIDER);
    for (const [key] of gated) assert.equal(await call(key), api(key) ? "403" : "no-access", `not a member: ${key}`);
    await signIn(VIEWER);
    for (const [key, need] of gated) assert.equal(await call(key), need === "VIEWER" ? "through" : api(key) ? "403" : "read-only", `viewer: ${key}`);
    assert.equal(await snapshot(), untouched, "a refused request wrote something");
    for (const [email, via] of [[ADMIN], [OWNER], ["", "passcode"]] as const) {
      await signIn(email, via);
      for (const [key] of gated) assert.equal(await call(key), "through", `${email || via}: ${key}`);
    }
    for (const [key, need] of Object.entries(SURFACE)) {
      if (need !== "cron") continue;
      const [file, method] = key.split("#");
      const mod = (await import(`../src/app/${file}`)) as Record<string, (r: Request) => Promise<Response>>;
      assert.equal((await mod[method](new Request("http://localhost/x", { method }))).status, 401, `cron route without the secret: ${key}`);
    }

    // ---- older cookies gain the user id and keep their expiry
    const issued = Date.now() - 3 * 86_400_000;
    for (const [email, via, user] of [[OWNER, undefined, owner], ["", "passcode", admin]] as const) {
      const old = (await verifySessionToken(await createSessionToken(email, issued, via)))!;
      assert.equal(old.uid, undefined);
      const upgraded = await upgradedSession(client, old);
      assert.deepEqual(upgraded, { ...old, uid: user.id });
      assert.equal(await upgradedSession(client, upgraded!), null);

      // in an action or route handler, requireMember does it
      cookie = await createSessionToken(email, issued, via);
      assert.equal(await call("admin/reports/year/csv/route.ts#GET"), "through");
      const after = (await verifySessionToken(cookie))!;
      assert.equal(after.uid, user.id);
      assert.ok(Math.abs(after.exp - old.exp) <= 1, "expiry unchanged");

      // on a page, the proxy does it
      const { proxy } = await import("../src/proxy");
      const { NextRequest } = await import("next/server");
      const res = await proxy(new NextRequest("http://localhost/admin", { headers: { cookie: `${SESSION_COOKIE}=${await createSessionToken(email, issued, via)}` } }));
      assert.equal((await verifySessionToken(res.cookies.get(SESSION_COOKIE)?.value))?.uid, user.id);
    }
  } finally {
    await h.close();
  }
  console.log(`ok  access: ${found.length} entry points; roles, fallback, passcode, cookie upgrade`);
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
