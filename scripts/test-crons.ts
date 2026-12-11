// The monthly jobs across two tenants, end to end against a throwaway database, with Plaid, Clover and the Apps Script faked:
// each business's own recipients, notice addresses and workbook; one failing doesn't stop the other; the time budget and
// resuming; the switches; the dry run; the per-bank and per-person locks; and the Clover connector's status. (Audit case 8.)
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PlaidApi } from "plaid";
import { tenantHarness } from "./lib/tenant-harness";

type Sent = { type: string; to?: string[]; recipients?: string[]; workbookName?: string; businessName?: string; subject?: string; test?: boolean };
const sent: Sent[] = [];
const pings = { n: 0 };
let failWorkbook: string | null = null;
let cloverStatus: number | "timeout" = 200;

globalThis.fetch = (async (url: string, init?: { body?: string }) => {
  if (String(url).includes("script.example")) {
    const body = JSON.parse(String(init!.body)) as Sent;
    if (body.type === "ping") {
      pings.n++;
      return new Response(JSON.stringify({ ok: true, scriptVersion: 2 }));
    }
    sent.push(body);
    return new Response(JSON.stringify(body.workbookName === failWorkbook ? { ok: false, error: "Drive is full" } : { ok: true }));
  }
  if (cloverStatus === "timeout") throw Object.assign(new Error("slow"), { name: "TimeoutError" });
  return new Response(JSON.stringify({ name: "Fake Merchant" }), { status: cloverStatus });
}) as typeof fetch;

const synced: string[] = [];
const answer = async (data: unknown) => ({ data }) as never;
Object.assign(PlaidApi.prototype, {
  itemGet: () => answer({ item: { institution_id: "ins_test", error: null, consent_expiration_time: null } }),
  accountsGet: () => answer({ item: { institution_id: "ins_test" }, accounts: [] }),
  transactionsSync: (req: { access_token: string }) => {
    synced.push(req.access_token);
    return answer({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false });
  },
});

// May has no transactions, so nothing blocks a lock. The 5th of June.
const JUNE = Date.parse("2026-06-05T15:00:00Z");
const ON = { REPORTS_AUTO_SEND: "true" };

async function main() {
  for (const k of Object.keys(process.env)) if (/^(CLOVER_|PLAID_|APPS_SCRIPT_|DEV_AUTH_BYPASS|DIRECT_URL|REPORTS_)/.test(k)) delete process.env[k];
  Object.assign(process.env, {
    ENCRYPTION_KEY: randomBytes(32).toString("base64"), PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "test", PLAID_SECRET: "test",
    APPS_SCRIPT_URL: "https://script.example/exec", APPS_SCRIPT_SECRET: "s".repeat(20), APP_URL: "https://app.example",
  });

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const { encrypt } = await import("../src/lib/crypto");
  const { runCron, dryRunCron } = await import("../src/lib/system/cron-run");
  const { systemScope } = await import("../src/lib/system/scope");
  const { claimAppLock, releaseAppLock } = await import("../src/lib/system/app-lock");
  const { syncPlaidItem } = await import("../src/lib/plaid/sync");
  const { createLinkToken, abandonLink, PlaidConnectInProgressError } = await import("../src/lib/plaid");
  const { loadClover, cloverErrorCode, recordCloverStatus } = await import("../src/lib/clover/credentials");
  const log = console.error;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));

  try {
    // each business with its own people, recipients and workbook; "other" is older, so it is handled first
    for (const [t, tag, workbook] of [[shop, "shop", "Yummy Finances"], [other, "llc", "Other LLC Books"]] as const) {
      await client.business.update({ where: { id: t.id }, data: { autoSend: true, workbookName: workbook, reportRecipients: [`reports@${tag}.test`] } });
      await client.plaidItem.updateMany({ where: { businessId: t.id }, data: { accessTokenEnc: encrypt(`access-${tag}`) } });
      for (const [role, who] of [["OWNER", "owner"], ["ADMIN", "admin"], ["VIEWER", "viewer"]] as const) {
        const u = await client.user.create({ data: { email: `${who}@${tag}.test` } });
        await client.membership.create({ data: { userId: u.id, businessId: t.id, role } });
      }
    }
    // a locked month can't be deleted, so each later case closes the next one
    const fifth = (month: number) => () => Date.parse(`2026-${String(month).padStart(2, "0")}-05T15:00:00Z`);
    const reset = () => {
      sent.length = 0;
      synced.length = 0;
    };
    const statuses = (r: { tenants: { tenant: string; status: string }[] }) => Object.fromEntries(r.tenants.map((t) => [t.tenant, t.status]));
    const reports = () => sent.filter((s) => s.type === "monthly_report").map((s) => [s.workbookName, s.recipients]);

    // ---- the switches: both, or nothing
    assert.deepEqual(await runCron("monthly-close", { env: {}, now: () => JUNE }), { status: "disabled", tenants: [] });
    await client.business.updateMany({ data: { autoSend: false } });
    assert.deepEqual((await runCron("monthly-close", { env: ON, now: () => JUNE })).tenants, []);
    assert.deepEqual([sent.length, synced.length, await client.jobRun.count()], [0, 0, 0]);

    // ---- a dry run says what would happen and does nothing, switches off or not
    const dry = await dryRunCron("monthly-close", { env: {}, now: () => JUNE });
    assert.equal(dry.masterSwitch, false);
    assert.deepEqual(dry.tenants.map((t) => [t.tenant, t.status, t.would]), [["other-llc", "off", "lock and email the report to 1 recipient(s)"], ["shop", "off", "lock and email the report to 1 recipient(s)"]]);
    assert.ok(!JSON.stringify(dry).includes("@"), "no addresses");
    const nudgeDry = await dryRunCron("review-nudge", { env: {}, now: () => Date.parse("2026-04-03T15:00:00Z") });
    for (const t of nudgeDry.tenants) assert.match(String(t.would), /^email 2 owner\/admin about \d+ unreviewed$/);
    assert.deepEqual([sent.length, synced.length, await client.jobRun.count(), await client.monthSnapshot.count()], [0, 0, 0, 0]);
    await client.business.updateMany({ data: { autoSend: true } });

    // ---- each business's own recipients and workbook, each bank synced once
    const first = await runCron("monthly-close", { env: ON, now: () => JUNE });
    assert.deepEqual(statuses(first), { "other-llc": "sent", shop: "sent" });
    assert.deepEqual(reports(), [["Other LLC Books", ["reports@llc.test"]], ["Yummy Finances", ["reports@shop.test"]]]);
    assert.deepEqual([...synced].sort(), ["access-llc", "access-shop"]);
    sent.length = 0;
    assert.deepEqual(statuses(await runCron("monthly-close", { env: ON, now: () => JUNE })), { "other-llc": "already_done", shop: "already_done" });
    assert.equal(sent.length, 0, "a repeat sends nothing");

    // ---- one failing is reported and doesn't stop the other; it is not repeated without being asked
    reset();
    failWorkbook = "Other LLC Books";
    const mixed = await runCron("monthly-close", { env: ON, now: fifth(7) });
    assert.deepEqual(statuses(mixed), { "other-llc": "send_failed", shop: "sent" });
    const notice = sent.find((s) => s.type === "notice")!;
    assert.deepEqual(notice.to, ["owner@llc.test", "admin@llc.test"], "its own owner and admin, no viewer, nobody from the shop");
    failWorkbook = null;
    sent.length = 0;
    assert.deepEqual(statuses(await runCron("monthly-close", { env: ON, now: fifth(7) })), { "other-llc": "already_done", shop: "already_done" });
    assert.equal(sent.length, 0);
    assert.equal(statuses(await runCron("monthly-close", { env: ON, now: fifth(7), retry: true }))["other-llc"], "sent");
    assert.deepEqual(reports(), [["Other LLC Books", ["reports@llc.test"]]]);

    // ---- a tenant that throws outright doesn't stop the next one either
    reset();
    await client.business.update({ where: { id: other.id }, data: { timezone: "Not/AZone" } });
    assert.deepEqual(statuses(await runCron("monthly-close", { env: ON, now: fifth(8) })), { "other-llc": "failed", shop: "sent" });
    await client.business.update({ where: { id: other.id }, data: { timezone: "America/Denver" } });

    // ---- nobody to send to: blocked BEFORE locking
    reset();
    await client.business.update({ where: { id: other.id }, data: { reportRecipients: [] } });
    assert.equal(statuses(await runCron("monthly-close", { env: ON, now: fifth(9) }))["other-llc"], "blocked");
    assert.equal(await client.monthSnapshot.count({ where: { businessId: other.id, month: "2026-08" } }), 0);
    await client.business.update({ where: { id: other.id }, data: { reportRecipients: ["reports@llc.test"] } });

    // ---- out of time: the rest wait, and the next run does only them
    reset();
    let clock = fifth(10)();
    const slow = () => (clock += 60_000);
    const cut = await runCron("monthly-close", { env: ON, now: slow, budgetMs: 1 });
    assert.deepEqual(statuses(cut), { "other-llc": "sent", shop: "deferred" });
    assert.deepEqual(synced, ["access-llc"], "no sync for a tenant that is waiting");
    assert.equal(await client.jobRun.count({ where: { businessId: shop.id, job: "monthly-close", period: "2026-09" } }), 0, "not claimed");
    sent.length = 0;
    assert.deepEqual(statuses(await runCron("monthly-close", { env: ON, now: fifth(10) })), { "other-llc": "already_done", shop: "sent" });
    assert.deepEqual(reports(), [["Yummy Finances", ["reports@shop.test"]]]);

    // ---- the review nudge goes to each business's own owners and admins (March has unreviewed rows)
    reset();
    const nudge = await runCron("review-nudge", { env: ON, now: () => Date.parse("2026-04-03T15:00:00Z") });
    assert.deepEqual(statuses(nudge), { "other-llc": "sent", shop: "sent" });
    assert.deepEqual(sent.map((s) => s.to), [["owner@llc.test", "admin@llc.test"], ["owner@shop.test", "admin@shop.test"]]);

    // ---- locks: one sync per bank, one Link session per person
    const itemId = (await client.plaidItem.findFirstOrThrow({ where: { businessId: shop.id } })).id;
    assert.ok(await claimAppLock(`plaid-item:${itemId}`, "10 minutes"));
    await assert.rejects(syncPlaidItem(systemScope(shop.id), itemId), /already being synced/);
    await releaseAppLock(`plaid-item:${itemId}`);
    assert.equal((await syncPlaidItem(systemScope(shop.id), itemId)).outcome, "synced");
    assert.equal((await syncPlaidItem(systemScope(shop.id), itemId)).outcome, "synced", "released after a sync");
    const foreign = (await client.plaidItem.findFirstOrThrow({ where: { businessId: other.id } })).id;
    await assert.rejects(syncPlaidItem(systemScope(shop.id), foreign), /not found/);
    assert.equal(await client.appLock.count({ where: { key: `plaid-item:${foreign}`, finishedAt: null } }), 0);

    Object.assign(PlaidApi.prototype, { linkTokenCreate: () => answer({ link_token: "lt" }) });
    assert.equal(await createLinkToken(systemScope(shop.id), "person-1"), "lt");
    await assert.rejects(createLinkToken(systemScope(other.id), "person-1"), PlaidConnectInProgressError, "the same person, whichever business");
    assert.equal(await createLinkToken(systemScope(shop.id), "person-2"), "lt", "someone else isn't held up");
    await abandonLink("person-1");
    assert.equal(await createLinkToken(systemScope(other.id), "person-1"), "lt");

    // ---- the Clover connector: only a refusal is an ERROR
    await client.connector.create({ data: { businessId: shop.id, type: "CLOVER", externalId: "M", credentialsEnc: encrypt("t"), status: "OK" } });
    const tdb = systemScope(shop.id).db;
    const check = async (status: number | "timeout") => {
      cloverStatus = status;
      const clover = (await loadClover(tdb, shop))!;
      Object.assign(clover, { maxRetries: 0 });
      const code = await clover.getMerchant().then(() => null, cloverErrorCode);
      await recordCloverStatus(tdb, shop.id, code);
      const row = await client.connector.findFirstOrThrow({ where: { businessId: shop.id } });
      return [row.status, row.lastErrorCode];
    };
    assert.deepEqual(await check(503), ["OK", "HTTP_503"]);
    assert.deepEqual(await check("timeout"), ["OK", "UNREACHABLE"]);
    assert.deepEqual(await check(401), ["ERROR", "HTTP_401"]);
    assert.deepEqual(await check(503), ["ERROR", "HTTP_503"], "a blip doesn't clear a real refusal");
    assert.deepEqual(await check(200), ["OK", null]);
    assert.deepEqual(await check(403), ["ERROR", "HTTP_403"]);

    // ---- two businesses can't share a workbook (last: PGlite drops the socket on an error)
    await assert.rejects(client.business.update({ where: { id: other.id }, data: { workbookName: "Yummy Finances" } }));
  } finally {
    console.error = log;
    await h.close();
  }
  console.log("ok  crons: each business's recipients and workbook, isolation of failures, budget and resume, switches, dry run, locks, Clover status");
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
