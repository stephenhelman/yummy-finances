// Connector credentials: which ones a tenant gets, the import, key rotation, and that one tenant can never load another's.
// Throwaway database built from the real migrations; Clover is faked; nothing reads .env.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { tenantHarness } from "./lib/tenant-harness";

const TOKEN = "env-token-SECRET-VALUE";
const key = () => randomBytes(32).toString("base64");

/** A merchant endpoint that remembers who asked, with what. */
function fakeClover(status = 200) {
  const calls: { merchantId: string; auth: string }[] = [];
  const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ merchantId: new URL(url).pathname.split("/")[3], auth: init.headers.Authorization });
    return new Response(JSON.stringify({ name: "Fake Merchant" }), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function main() {
  for (const k of Object.keys(process.env)) if (/^(CLOVER_|PLAID_|DIRECT_URL)/.test(k)) delete process.env[k];
  Object.assign(process.env, { ENCRYPTION_KEY: key(), PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "test", PLAID_SECRET: "test" });
  delete process.env.ENCRYPTION_KEY_PREVIOUS;

  const h = await tenantHarness();
  const { client, shop, other } = h;
  const { systemScope } = await import("../src/lib/system/scope");
  const { cloverSource, loadClover, CloverCredentialsError } = await import("../src/lib/clover/credentials");
  const { importCloverConnector, ImportRefused } = await import("../src/lib/clover/import");
  const { encrypt, probeKey } = await import("../src/lib/crypto");
  const { allStoresFor, rotateAll } = await import("../src/lib/system/rotate-tokens");
  const { runAndRecordManualSync, getLastCloverSyncAt } = await import("../src/lib/sync-now");

  const logged: string[] = [];
  const real = { log: console.log, warn: console.warn, error: console.error };
  for (const m of ["log", "warn", "error"] as const) console[m] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));

  const dbShop = systemScope(shop.id, client).db;
  const dbOther = systemScope(other.id, client).db;
  const SHOP = { id: shop.id, slug: "shop" };
  const OTHER = { id: other.id, slug: "other-llc" };
  const env = { CLOVER_MERCHANT_ID: "ENVMERCHANT", CLOVER_API_TOKEN: TOKEN };
  const asks = async (r: Awaited<ReturnType<typeof loadClover>>, f: ReturnType<typeof fakeClover>) => {
    await r!.client.getMerchant();
    return f.calls.at(-1)!;
  };

  try {
    // ---- precedence with no row: env for the shop only, otherwise no POS
    const f = fakeClover();
    const viaEnv = await loadClover(dbShop, SHOP, { env, fetchImpl: f.fetchImpl, now: 0 });
    assert.equal(viaEnv!.source, "env");
    assert.deepEqual(await asks(viaEnv, f), { merchantId: "ENVMERCHANT", auth: `Bearer ${TOKEN}` });
    assert.equal(await loadClover(dbOther, OTHER, { env }), null);
    assert.equal(await cloverSource(dbOther, OTHER, env), null);
    assert.equal(await loadClover(dbShop, SHOP, { env: {} }), null);
    const warnings = () => logged.filter((l) => l.includes("no Connector yet")).length;
    await loadClover(dbShop, SHOP, { env, now: 59 * 60_000 });
    assert.equal(warnings(), 1, "logged once within the hour");
    await loadClover(dbShop, SHOP, { env, now: 61 * 60_000 });
    assert.equal(warnings(), 2);

    // ---- a tenant with no POS: sync says so and nothing fails
    const { summary } = await runAndRecordManualSync({ ...systemScope(other.id, client), banks: { ...systemScope(other.id, client).banks, list: (async () => []) as never } }, { ...OTHER, timezone: "America/Denver" }, "t");
    assert.deepEqual([summary.ok, summary.lines.includes("No POS connected.")], [true, true]);
    assert.equal(await getLastCloverSyncAt(dbOther, other.id), null, "nothing was synced");

    // ---- import: encrypts, is idempotent, returns counts only
    const g = fakeClover();
    const run = () => importCloverConnector(dbShop, shop.id, { env, fetchImpl: g.fetchImpl });
    assert.deepEqual(await run(), { created: 1, updated: 0, unchanged: 0, verified: 1 });
    const first = await client.connector.findFirstOrThrow({ where: { businessId: shop.id } });
    assert.deepEqual([first.externalId, first.externalName, first.status], ["ENVMERCHANT", "Fake Merchant", "OK"]);
    assert.ok(!first.credentialsEnc.includes(TOKEN));
    assert.deepEqual(await run(), { created: 0, updated: 0, unchanged: 1, verified: 1 });
    assert.equal((await client.connector.findFirstOrThrow({ where: { businessId: shop.id } })).credentialsEnc, first.credentialsEnc);
    assert.deepEqual(await importCloverConnector(dbShop, shop.id, { env: { ...env, CLOVER_API_TOKEN: "newer-token" }, fetchImpl: fakeClover(401).fetchImpl }), { created: 0, updated: 1, unchanged: 0, verified: 0 });
    assert.deepEqual((await client.connector.findFirstOrThrow({ where: { businessId: shop.id } })).lastErrorCode, "HTTP_401");
    await assert.rejects(importCloverConnector(dbShop, shop.id, { env: { ...env, CLOVER_MERCHANT_ID: "SOMEONE_ELSE" } }), ImportRefused);
    await assert.rejects(importCloverConnector(dbShop, shop.id, { env: {} }), ImportRefused);
    await run();
    assert.equal(await client.connector.count(), 1);

    // ---- the connector beats the environment
    const c = fakeClover();
    const stored = await loadClover(dbShop, SHOP, { env: { CLOVER_MERCHANT_ID: "IGNORED", CLOVER_API_TOKEN: "ignored" }, fetchImpl: c.fetchImpl });
    assert.equal(stored!.source, "connector");
    assert.deepEqual(await asks(stored, c), { merchantId: "ENVMERCHANT", auth: `Bearer ${TOKEN}` });

    // ---- tenant B can never load A's connector, whatever it asks with
    assert.equal(await loadClover(dbOther, OTHER, { env: {} }), null);
    for (const asked of [SHOP, { id: shop.id, slug: "other-llc" }]) await assert.rejects(loadClover(dbOther, asked, { env }), /another tenant/, "B's client, A's id");
    await assert.rejects(cloverSource(dbOther, SHOP, env), /another tenant/);
    // the shop's slug on B's own id still finds no row of A's
    assert.equal(await loadClover(dbOther, { id: other.id, slug: "shop" }, { env: {} }), null);
    assert.deepEqual(await dbOther.connector.findMany(), []);
    assert.equal((await dbOther.connector.updateMany({ where: { id: first.id }, data: { status: "ERROR" } })).count, 0);
    await assert.rejects(async () => void (await dbOther.connector.findMany({ where: { businessId: shop.id } })), /another tenant/);
    // one merchant can't feed two tenants (last, as the failed insert drops PGlite's socket connection)
    await client.connector.create({ data: { businessId: other.id, type: "CLOVER", externalId: "THEIRS", credentialsEnc: encrypt("their-token") } });

    // ---- preflight: the stored credentials, the merchant and the timezone; a warning while the env fallback is in use
    {
      const { runPreflight } = await import("../src/lib/system/preflight");
      const realFetch = globalThis.fetch;
      let zone = "America/Denver";
      globalThis.fetch = (async () => new Response(JSON.stringify({ name: "Fake Merchant", timezone: zone }))) as typeof fetch;
      const clover = async (tenant: string) =>
        (await runPreflight({ context: "cli", tenant, env: { DATABASE_URL: "postgresql://unused", ...env } as unknown as NodeJS.ProcessEnv })).filter((x) => x.name.startsWith("clover:")).map((x) => [x.name, x.status]);
      const ok = [["clover: connector", "pass"], ["clover: merchant", "pass"], ["clover: timezone", "pass"]];
      assert.deepEqual(await clover("shop"), ok);
      zone = "America/Chicago";
      assert.deepEqual((await clover("shop"))[2], ["clover: timezone", "fail"]);
      zone = "America/Denver";
      await client.connector.deleteMany({ where: { businessId: shop.id } });
      assert.deepEqual(await clover("shop"), [["clover: connector", "warn"], ok[1], ok[2]]);
      await client.connector.deleteMany({ where: { businessId: other.id } });
      assert.deepEqual(await clover("other-llc"), [["clover: connector", "info"]]);
      globalThis.fetch = realFetch;
      await run();
      await client.connector.create({ data: { businessId: other.id, type: "CLOVER", externalId: "THEIRS", credentialsEnc: encrypt("their-token") } });
    }

    // ---- an unreadable row is an error, never a fallback
    const goodKey = process.env.ENCRYPTION_KEY!;
    process.env.ENCRYPTION_KEY = key();
    await assert.rejects(loadClover(dbShop, SHOP, { env }), CloverCredentialsError);
    process.env.ENCRYPTION_KEY = goodKey;

    // ---- rotation covers connectors, and reports both kinds
    await client.plaidItem.updateMany({ data: { accessTokenEnc: encrypt("access-sandbox-x") } });
    const next = key();
    Object.assign(process.env, { ENCRYPTION_KEY: next, ENCRYPTION_KEY_PREVIOUS: goodKey });
    const r = await rotateAll(allStoresFor(client));
    assert.deepEqual([r.connectors, r.plaidItems.rotated, r.rotated, r.total, r.failed], [{ total: 2, rotated: 2, alreadyCurrent: 0, failed: 0 }, 2, 4, 4, 0]);
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    for (const row of await client.connector.findMany()) assert.equal(probeKey(row.credentialsEnc), "current");
    assert.equal((await rotateAll(allStoresFor(client))).alreadyCurrent, 4);

    assert.ok(!logged.some((l) => l.includes(TOKEN) || l.includes("newer-token")), "no token is ever logged");
  } finally {
    Object.assign(console, real);
    await h.close();
  }
  console.log("ok  connectors: precedence, no POS, import, tenant isolation, rotation");
}

main().catch((e) => {
  process.stdout.write(`${e.stack ?? e}\n`);
  process.exit(1);
});
