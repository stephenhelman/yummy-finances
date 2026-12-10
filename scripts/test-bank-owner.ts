// Who is recorded as a bank's owner when it is connected or reconnected: the real route handlers and Plaid code, with Plaid's
// API answers faked and a throwaway database. Nothing is sent anywhere.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Module from "node:module";
import { PlaidApi } from "plaid";
import { SESSION_COOKIE, createSessionToken } from "../src/lib/session";
import { tenantHarness } from "./lib/tenant-harness";

let cookie: string | undefined;
const jar = { get: (name: string) => (name === SESSION_COOKIE && cookie ? { name, value: cookie } : undefined), set: () => {}, delete: () => {} };
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => (request === "next/headers" ? { cookies: async () => jar } : load(request, ...rest));

let bank = "ins_one"; // the bank the next connection is for
let loginError: { error_code: string } | null = null;
const answer = async (data: unknown) => ({ data }) as never;
Object.assign(PlaidApi.prototype, {
  itemPublicTokenExchange: () => answer({ access_token: `access-${bank}`, item_id: `item-${bank}` }),
  accountsGet: () => answer({ item: { institution_id: bank }, accounts: [{ account_id: `acct-${bank}`, name: "Checking", mask: "1111", type: "depository", subtype: "checking" }] }),
  institutionsGetById: () => answer({ institution: { name: bank } }),
  itemGet: () => answer({ item: { institution_id: bank, error: loginError, consent_expiration_time: null } }),
  itemRemove: () => answer({}),
});

async function main() {
  Object.assign(process.env, { AUTH_SECRET: "a".repeat(40), ENCRYPTION_KEY: randomBytes(32).toString("base64"), PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "test", PLAID_SECRET: "test" });
  delete process.env.PLAID_REDIRECT_URI;
  delete process.env.DEV_AUTH_BYPASS;

  const h = await tenantHarness();
  const { client, shop, other } = h;
  try {
    const user = async (email: string, role: "OWNER" | "ADMIN") => {
      const u = await client.user.create({ data: { email, isPlatformAdmin: role === "ADMIN" } });
      await client.membership.create({ data: { userId: u.id, businessId: shop.id, role } });
      return u;
    };
    const owner = await user("owner@example.test", "OWNER");
    const admin = await user("admin@example.test", "ADMIN");

    const { POST: exchange } = await import("../src/app/api/t/[slug]/plaid/exchange/route");
    const { POST: reconnect } = await import("../src/app/api/t/[slug]/plaid/reconnect/route");
    const post = async (route: typeof exchange, as: { email: string }, body: object) => {
      cookie = await createSessionToken(as.email);
      return route(new Request("http://localhost/x", { method: "POST", headers: { origin: "http://localhost" }, body: JSON.stringify(body) }), { params: Promise.resolve({ slug: "shop" }) });
    };
    const ownerOf = async (id: string) => (await client.plaidItem.findUniqueOrThrow({ where: { id } })).ownerUserId;
    const claims = () => client.auditLog.count({ where: { action: "plaidItem.owner" } });

    // a new bank belongs to whoever connected it
    assert.equal((await post(exchange, owner, { public_token: "public-1" })).status, 200);
    const item = await client.plaidItem.findUniqueOrThrow({ where: { plaidItemId: "item-ins_one" } });
    assert.equal(item.ownerUserId, owner.id);

    // connecting the same bank again is refused and changes nothing
    assert.equal((await post(exchange, admin, { public_token: "public-2" })).status, 409);
    assert.equal(await ownerOf(item.id), owner.id);

    // reconnecting never replaces an owner
    assert.equal((await post(reconnect, admin, { item_id: item.id })).status, 200);
    assert.equal(await ownerOf(item.id), owner.id);
    assert.equal(await claims(), 0);

    // with none recorded, a reconnect that didn't work claims nothing; one that did records who did it
    await client.plaidItem.update({ where: { id: item.id }, data: { ownerUserId: null } });
    loginError = { error_code: "ITEM_LOGIN_REQUIRED" };
    assert.equal((await post(reconnect, admin, { item_id: item.id })).status, 200);
    assert.equal(await ownerOf(item.id), null);
    loginError = null;
    assert.equal((await post(reconnect, admin, { item_id: item.id })).status, 200);
    assert.equal(await ownerOf(item.id), admin.id);
    assert.equal(await claims(), 1);

    // the shop's URL with another tenant's bank: refused, and that bank is untouched
    const theirs = await client.plaidItem.findFirstOrThrow({ where: { businessId: other.id } });
    assert.notEqual((await post(reconnect, admin, { item_id: theirs.id })).status, 200);
    assert.deepEqual(await client.plaidItem.findUniqueOrThrow({ where: { id: theirs.id } }), theirs);

    // a second bank, connected by the other person
    bank = "ins_two";
    assert.equal((await post(exchange, admin, { public_token: "public-3" })).status, 200);
    assert.equal((await client.plaidItem.findUniqueOrThrow({ where: { plaidItemId: "item-ins_two" } })).ownerUserId, admin.id);
  } finally {
    await h.close();
  }
  console.log("ok  bank owner: set on connect and reconnect when empty, never replaced, never across tenants");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
