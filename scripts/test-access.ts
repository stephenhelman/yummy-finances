// Membership and roles, against a throwaway database built from the real migrations. Every page, server action and route
// handler under src/app is listed below with the access it needs; one that isn't listed fails this test, and each listed one
// is called for real to prove it refuses who it should. Everything under t/[slug] takes the tenant from the URL (actions:
// the slug bound into the form), and answers a non-member exactly as it answers a tenant that does not exist: 404.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import Module from "node:module";
import { join } from "node:path";
import type { MembershipRole } from "../src/generated/prisma/client";
import { canSignIn, resolveAccess, upgradedSession, type Who } from "../src/lib/access";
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

// "public": no session needed. "cron": CRON_SECRET only. "signed-in": any user, no tenant. Otherwise the lowest role of the
// tenant in the URL that may use it.
type Need = "public" | "cron" | "signed-in" | Extract<MembershipRole, "VIEWER" | "ADMIN">;

const SURFACE: Record<string, Need> = {
  "page.tsx": "signed-in", // "/": on to one of the person's tenants
  "login/page.tsx": "public",
  "login/page.tsx#sendLink": "public",
  "auth/verify/page.tsx": "public",
  "no-access/page.tsx": "public",
  "banks/layout.tsx": "signed-in",
  "banks/page.tsx": "signed-in", // the person's own logins: only the owner of a login sees it
  "banks/move/page.tsx": "signed-in",
  "banks/actions.ts#askMoveAction": "signed-in",
  "banks/actions.ts#addStatementAccountAction": "signed-in",
  "banks/actions.ts#confirmMoveAction": "signed-in",
  "api/banks/exchange/route.ts#POST": "signed-in",
  "api/banks/health/route.ts#POST": "signed-in",
  "api/banks/link-token/route.ts#POST": "signed-in",
  "api/banks/link-token/route.ts#DELETE": "signed-in",
  "api/banks/link-token/update/route.ts#POST": "signed-in",
  "api/banks/reconnect/route.ts#POST": "signed-in",
  "plaid/oauth/page.tsx": "signed-in", // the bank returns here; the API routes it calls check the tenant
  "tenants/layout.tsx": "signed-in",
  "tenants/new/page.tsx": "signed-in", // who may create is checked inside (create-tenant.ts), as is what may be copied
  "tenants/new/actions.ts#createTenantAction": "signed-in",
  "t/[slug]/settings/page.tsx": "ADMIN",
  "t/[slug]/settings/actions.ts#saveSettingsAction": "ADMIN",
  "t/[slug]/settings/actions.ts#memberAction": "ADMIN",
  "t/[slug]/settings/actions.ts#cloverAction": "ADMIN",
  "t/[slug]/layout.tsx": "VIEWER",
  "t/[slug]/page.tsx": "VIEWER",
  "t/[slug]/connections/page.tsx": "VIEWER",
  "t/[slug]/transactions/page.tsx": "VIEWER",
  "t/[slug]/review/page.tsx": "VIEWER",
  "t/[slug]/rules/page.tsx": "VIEWER",
  "t/[slug]/reports/page.tsx": "VIEWER",
  "t/[slug]/reports/[month]/page.tsx": "VIEWER",
  "t/[slug]/reports/year/page.tsx": "VIEWER",
  "t/[slug]/reports/year/csv/route.ts#GET": "VIEWER",
  "t/[slug]/reports/[month]/lock/page.tsx": "ADMIN",
  "t/[slug]/reports/file-past/page.tsx": "ADMIN",
  "t/[slug]/statements/page.tsx": "ADMIN",
  "t/[slug]/statements/[id]/page.tsx": "ADMIN",
  "t/[slug]/statements/actions.ts#importStatementAction": "ADMIN",
  "t/[slug]/statements/actions.ts#deleteStatementAction": "ADMIN",
  "t/[slug]/statements/actions.ts#deleteOriginalAction": "ADMIN",
  "api/t/[slug]/statements/route.ts#POST": "ADMIN",
  "api/t/[slug]/statements/[id]/file/route.ts#GET": "ADMIN",
  "t/[slug]/connections/actions.ts#setAccountIncluded": "ADMIN",
  "t/[slug]/reports/actions.ts#setSalesTaxInRevenueAction": "ADMIN",
  "t/[slug]/reports/close-actions.ts#lockAndSendAction": "ADMIN",
  "t/[slug]/reports/close-actions.ts#resendAction": "ADMIN",
  "t/[slug]/reports/close-actions.ts#sendTestAction": "ADMIN",
  "t/[slug]/reports/close-actions.ts#fileMonthsAction": "ADMIN",
  "t/[slug]/review/actions.ts#classifyAction": "ADMIN",
  "t/[slug]/review/actions.ts#undoAction": "ADMIN",
  "t/[slug]/rules/actions.ts#confirmRuleAction": "ADMIN",
  "t/[slug]/rules/actions.ts#changeRuleAction": "ADMIN",
  "t/[slug]/rules/actions.ts#setRuleActiveAction": "ADMIN",
  "t/[slug]/rules/actions.ts#labelRecipientAction": "ADMIN",
  ...Object.fromEntries(
    ["addCategory", "renameCategory", "moveCategory", "reorderCategory", "showWhenZero", "quickPick", "archiveCategory", "restoreCategory", "mergeCategory", "addGroup", "renameGroup", "reorderGroup"]
      .map((n) => [`t/[slug]/rules/category-actions.ts#${n}Action`, "ADMIN" as const]),
  ),
  "api/t/[slug]/sync-now/route.ts#POST": "ADMIN",
  "api/auth/logout/route.ts#POST": "public",
  "api/auth/passcode/route.ts#POST": "public",
  "api/auth/verify/route.ts#POST": "public",
  "api/admin/apply-rules/route.ts#POST": "cron",
  "api/admin/backfill-clover/route.ts#POST": "cron",
  "api/admin/bootstrap-tenants/route.ts#POST": "cron",
  "api/admin/import-clover-connector/route.ts#POST": "cron",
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

type Outcome = "login" | "no-access" | "read-only" | "403" | "404" | "through";

/** Calls an entry point for a tenant's URL with the current cookie and says whether the gate stopped it. */
async function call(key: string, slug = "shop"): Promise<Outcome> {
  const [file, name] = key.split("#");
  const mod = (await import(`../src/app/${file}`)) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  try {
    if (file.endsWith("route.ts")) {
      const method = name!;
      const res = (await mod[method](new Request("http://localhost/x", { method, headers: { origin: "http://localhost" }, ...(method === "GET" ? {} : { body: "{}" }) }), { params: Promise.resolve({ slug, id: "doc-1" }) })) as Response;
      if (res.status === 403 && ((await res.clone().json()) as { error: string }).error === "forbidden") return "403";
      return res.status === 404 && ((await res.clone().json()) as { error: string }).error === "not_found" ? "404" : "through";
    }
    if (name) {
      const form = new FormData();
      form.set("value", "1");
      form.set("month", "2026-03");
      await (file.startsWith("t/") ? mod[name](slug, form) : mod[name](form));
    } else {
      await mod.default({ children: null, params: Promise.resolve({ slug, month: "2026-03", id: "doc-1" }), searchParams: Promise.resolve({}) });
    }
    return "through";
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? "";
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return "404";
    if (!digest.startsWith("NEXT_REDIRECT")) return "through"; // it got past the gate and failed on the empty request
    const to = digest.split(";")[2];
    return to === "/login" ? "login" : to === "/no-access" ? "no-access" : to === "/no-access?reason=role" ? "read-only" : "through";
  }
}

const ADMIN = "admin@example.test";
const OWNER = "owner@example.test";
const VIEWER = "viewer@example.test";
const OUTSIDER = "outsider@example.test"; // a member of the other tenant only
const LISTED = "listed@example.test"; // in ADMIN_USER_EMAILS, but no User row

async function main() {
  const found = entryPoints().sort();
  assert.deepEqual(found.filter((k) => !(k in SURFACE)), [], "new entry points: add each to SURFACE with the access it needs");
  assert.deepEqual(Object.keys(SURFACE).filter((k) => !found.includes(k)), [], "listed in SURFACE but gone");

  process.env.AUTH_SECRET = "a".repeat(40);
  process.env.CRON_SECRET = "c".repeat(32);
  process.env.ADMIN_USER_EMAILS = [ADMIN, OWNER, LISTED].join(",");
  process.env.LOGIN_PASSCODE = "p".repeat(24);
  for (const k of Object.keys(process.env)) if (/^(PLAID_|CLOVER_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL|BLOB_)/.test(k)) delete process.env[k];
  console.error = () => {}; // routes log their failures; the ones that get past the gate are expected to fail

  const h = await tenantHarness();
  const { client, shop, other } = h;
  // something for the statement page and download to find
  await client.statementDocument.create({
    data: { id: "doc-1", businessId: shop.id, accountId: shop.accountId, format: "boa-checking", parserVersion: 1, last4: "0000", periodStart: new Date("2025-01-01"), periodEnd: new Date("2025-01-31"), openingCents: 0, closingCents: 0, tieOut: { ok: true, checks: [] }, sha256: "x", byteSize: 1, pageCount: 1, blobKey: "k" },
  });
  const access = (who: Who, min: MembershipRole = "ADMIN", on = { id: shop.id }) => resolveAccess(client, who, on, min);
  const kind = async (...args: Parameters<typeof access>) => (await access(...args)).kind;
  const passcode: Who = { email: "", via: "passcode" };
  const signIn = async (email: string, via?: "passcode") => void (cookie = await createSessionToken(email, Date.now(), via));
  const gated = Object.entries(SURFACE).filter(([, need]) => need === "VIEWER" || need === "ADMIN") as [string, "VIEWER" | "ADMIN"][];
  const signedIn = Object.keys(SURFACE).filter((k) => SURFACE[k] === "signed-in");
  const api = (key: string) => /route\.ts#/.test(key);

  /** A sign-in link's token, as requestMagicLink stores it: under no tenant. */
  const link = async (email: string) => {
    const token = `token-for-${email}`;
    await client.loginToken.create({ data: { email, tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000) } });
    return token;
  };

  try {
    // ---- no users: the allowlist opens nothing, by address or by passcode
    assert.equal(await kind({ email: LISTED }, "VIEWER"), "signed-out");
    assert.equal(await kind(passcode, "VIEWER"), "signed-out");
    assert.equal(await canSignIn(client, LISTED), false);
    for (const [email, via] of [[LISTED], ["", "passcode"]] as const) {
      await signIn(email, via);
      for (const key of [...gated.map(([k]) => k), ...signedIn]) assert.equal(await call(key), "login", `no users, ${email || via}: ${key}`);
    }
    const { consumeMagicLink } = await import("../src/lib/system/auth");
    assert.equal(await consumeMagicLink(await link(LISTED)), null, "a link for an address with no user opens nothing");

    // ---- platform admin without a membership: nothing
    const admin = await client.user.create({ data: { email: ADMIN, isPlatformAdmin: true } });
    assert.equal(await kind({ email: ADMIN }, "VIEWER"), "no-access");
    assert.equal(await kind(passcode, "VIEWER"), "no-access");
    await signIn(ADMIN);
    for (const [key] of gated) assert.equal(await call(key), "404", `platform admin without membership: ${key}`);

    const owner = await client.user.create({ data: { email: OWNER } });
    await client.membership.create({ data: { userId: owner.id, businessId: shop.id, role: "OWNER" } });
    await client.membership.create({ data: { userId: admin.id, businessId: shop.id, role: "ADMIN" } });
    assert.equal(await kind({ email: LISTED }, "VIEWER"), "signed-out");
    assert.equal(await consumeMagicLink(await link(OWNER)), OWNER);

    // ---- members
    const viewer = await client.user.create({ data: { email: VIEWER } });
    await client.membership.create({ data: { userId: viewer.id, businessId: shop.id, role: "VIEWER" } });
    const outsider = await client.user.create({ data: { email: OUTSIDER } });
    await client.membership.create({ data: { userId: outsider.id, businessId: other.id, role: "OWNER" } });
    assert.equal(await canSignIn(client, VIEWER), true, "a member signs in without being in ADMIN_USER_EMAILS");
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
    const untouched = await snapshot();
    cookie = undefined;
    for (const key of [...gated.map(([k]) => k), ...signedIn]) assert.equal(await call(key), "login", `signed out: ${key}`);
    // a signed-out visitor learns nothing from the answer: a real tenant and a made-up one look the same
    for (const [key] of gated) assert.equal(await call(key, "no-such-tenant"), "login", `signed out, no such tenant: ${key}`);
    // not a member (isolation case 5): 404 everywhere, the same answer as for a tenant that does not exist
    await signIn(OUTSIDER);
    for (const [key] of gated) assert.equal(await call(key), "404", `not a member: ${key}`);
    for (const [key] of gated) assert.equal(await call(key, "no-such-tenant"), "404", `no such tenant: ${key}`);
    await signIn(VIEWER);
    for (const [key] of gated) assert.equal(await call(key, "other-llc"), "404", `a member of another tenant: ${key}`);
    for (const key of signedIn) assert.equal(await call(key), "through", `signed in: ${key}`);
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
      assert.equal(await call("t/[slug]/reports/year/csv/route.ts#GET"), "through");
      const after = (await verifySessionToken(cookie))!;
      assert.equal(after.uid, user.id);
      assert.ok(Math.abs(after.exp - old.exp) <= 1, "expiry unchanged");

      // on a page, the proxy does it
      const { proxy } = await import("../src/proxy");
      const { NextRequest } = await import("next/server");
      const res = await proxy(new NextRequest("http://localhost/t/shop", { headers: { cookie: `${SESSION_COOKIE}=${await createSessionToken(email, issued, via)}` } }));
      assert.equal((await verifySessionToken(res.cookies.get(SESSION_COOKIE)?.value))?.uid, user.id);
    }
  } finally {
    await h.close();
  }
  console.log(`ok  access: ${found.length} entry points; roles, membership only, 404 for non-members, passcode, cookie upgrade`);
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
