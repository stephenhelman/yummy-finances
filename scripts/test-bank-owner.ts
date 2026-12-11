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

const bank = "ins_one"; // the bank the next connection is for
let last = ""; // the Item the last exchange made: each login has its own Item and account ids
const loginError: { error_code: string } | null = null;
const answer = async (data: unknown) => ({ data }) as never;
Object.assign(PlaidApi.prototype, {
  itemPublicTokenExchange: (r: { public_token: string }) => answer({ access_token: `access-${(last = `${bank}-${r.public_token}`)}`, item_id: `item-${last}` }),
  accountsGet: (r: { access_token: string }) => answer({ item: { institution_id: bank }, accounts: [{ account_id: `acct-${r.access_token}`, name: "Checking", mask: "1111", type: "depository", subtype: "checking" }] }),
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

    const { POST: exchange } = await import("../src/app/api/banks/exchange/route");
    const { POST: reconnect } = await import("../src/app/api/banks/reconnect/route");
    const post = async (route: typeof exchange, as: { email: string }, body: object) => {
      cookie = await createSessionToken(as.email);
      return route(new Request("http://localhost/x", { method: "POST", headers: { origin: "http://localhost" }, body: JSON.stringify(body) }));
    };
    const item = (plaidItemId: string) => client.plaidItem.findUniqueOrThrow({ where: { plaidItemId } });
    const accountsOf = (id: string) => client.bankAccount.findMany({ where: { plaidItemId: id } });

    // a new bank belongs to whoever connected it, and its accounts start unassigned
    assert.equal((await post(exchange, owner, { public_token: "public-1" })).status, 200);
    const one = await item("item-ins_one-public-1");
    assert.equal(one.ownerUserId, owner.id);
    assert.deepEqual((await accountsOf(one.id)).map((a) => a.businessId), [null]);

    // the same person connecting the same login again is refused and changes nothing; the new Item is removed at Plaid
    assert.equal((await post(exchange, owner, { public_token: "public-2" })).status, 409);
    assert.equal(await client.plaidItem.count({ where: { ownerUserId: owner.id } }), 1);

    // somebody else's login at the same bank is their own: allowed
    assert.equal((await post(exchange, admin, { public_token: "public-3" })).status, 200);
    assert.equal(await client.plaidItem.count({ where: { ownerUserId: admin.id } }), 1);

    // reconnecting is for the owner alone; nobody else's reconnect replaces or claims anything
    assert.equal((await post(reconnect, owner, { item_id: one.id })).status, 200);
    assert.notEqual((await post(reconnect, admin, { item_id: one.id })).status, 200);
    assert.equal((await client.plaidItem.findUniqueOrThrow({ where: { id: one.id } })).ownerUserId, owner.id);
    assert.equal(await client.auditLog.count({ where: { action: "plaidItem.owner" } }), 0);

    // a login that is not the shop's or the person's: refused, and untouched
    const theirs = await client.plaidItem.findFirstOrThrow({ where: { accounts: { some: { businessId: other.id } } } });
    assert.notEqual((await post(reconnect, admin, { item_id: theirs.id })).status, 200);
    assert.deepEqual(await client.plaidItem.findUniqueOrThrow({ where: { id: theirs.id } }), theirs);
  } finally {
    await h.close();
  }
  console.log("ok  bank owner: set on connect, second logins allowed, same login refused, reconnect by the owner alone");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
