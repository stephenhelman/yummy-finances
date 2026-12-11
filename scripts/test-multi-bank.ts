// Multi-bank rules with no Plaid and no database: connect/duplicate/in-flight logic (plaid-connect),
// and per-bank sync isolation (sync-all). The database side is test-banks.ts.
import assert from "node:assert/strict";
import {
  PlaidConnectInProgressError,
  PlaidInstitutionAlreadyConnectedError,
  PlaidInstitutionUnknownError,
  connectWith,
  runExclusive,
  type ConnectDeps,
  type ExclusiveLock,
} from "../src/lib/plaid-connect";
import { syncBanks } from "../src/lib/plaid/sync-all";
import type { ItemSyncResult } from "../src/lib/plaid/sync";

// ---- fake Plaid + store -----------------------------------------------------------------------
type Account = { account_id: string; name: string; mask: string; type: string };
type Stored = { id: string; plaidItemId: string; institutionId: string; institutionName: string | null; accessToken: string; accounts: Account[] };
/** `logins`: what each public token turns out to be: a bank and the accounts the login sees. */
function fakeWorld(logins: Record<string, { institution: string | null; accounts: Omit<Account, "account_id">[] }>) {
  const items: Stored[] = [];
  const removed: string[] = [];
  const names: Record<string, string> = { ins_1: "First Platypus Bank", ins_2: "Tartan Bank" };
  let n = 0;
  const mine = (accessToken: string) => logins[accessToken.replace("access-", "")];
  const deps: ConnectDeps<Stored> = {
    async exchange(publicToken) {
      n++;
      return { accessToken: `access-${publicToken}`, plaidItemId: `item-${n}` };
    },
    async accounts(accessToken) {
      const l = mine(accessToken);
      return { institutionId: l.institution, accounts: l.accounts.map((a, i) => ({ ...a, account_id: `${accessToken}-${i}` })) };
    },
    async institutionName(id) {
      return names[id] ?? null;
    },
    // what userBanks.findSameLogin does: this person's Item at the bank that already has one of these accounts
    async findSameLogin(institutionId, accounts) {
      const same = (a: { name: string; mask?: string | null; type: string }, b: Account) => a.name === b.name && (a.mask ?? "") === b.mask && a.type === b.type;
      return items.find((i) => i.institutionId === institutionId && i.accounts.some((have) => accounts.some((a) => same(a, have)))) ?? null;
    },
    async create(a) {
      const row = { id: `row${items.length + 1}`, plaidItemId: a.plaidItemId, institutionId: a.institutionId, institutionName: a.institutionName, accessToken: a.accessToken, accounts: a.accounts as Account[] };
      items.push(row);
      return row;
    },
    async remove(accessToken) {
      removed.push(accessToken);
    },
  };
  return { deps, items, removed };
}

const checking = (mask = "1111") => ({ name: "Checking", mask, type: "depository" });
const card = (mask = "9999") => ({ name: "Card", mask, type: "credit" });

const synced = (): ItemSyncResult => ({
  outcome: "synced",
  itemStatus: "OK",
  status: "synced",
  counts: { apiAdded: 2, apiModified: 0, apiRemoved: 0, created: 2, updated: 0, unchanged: 0, removed: 0, superseded: 0, late: 0, audited: 0 },
  tenants: {},
  pages: 1,
  restarts: 0,
  nextCursor: "c",
});

async function main() {
  // ---- two banks connect ---------------------------------------------------------------------
  {
    const w = fakeWorld({ pt1: { institution: "ins_1", accounts: [checking()] }, pt2: { institution: "ins_2", accounts: [checking()] } });
    const a = await connectWith(w.deps, "pt1");
    const b = await connectWith(w.deps, "pt2"); // the same account names at ANOTHER bank are not the same login
    assert.deepEqual(w.items.map((i) => i.institutionName), ["First Platypus Bank", "Tartan Bank"]);
    assert.notEqual(a.id, b.id);
    assert.deepEqual(w.removed, [], "nothing removed at Plaid");
  }

  // ---- a second login at the same bank is allowed; the same login again is refused and removed at Plaid --------------
  {
    const w = fakeWorld({
      pt1: { institution: "ins_1", accounts: [checking("1111"), card("2222")] },
      second: { institution: "ins_1", accounts: [checking("3333")] }, // another login at the same bank: other accounts
      again: { institution: "ins_1", accounts: [checking("1111"), card("2222")] }, // the first login, signed in to a second time
      shared: { institution: "ins_1", accounts: [checking("4444"), card("2222")] }, // a different login that can also see one of the same accounts
    });
    await connectWith(w.deps, "pt1");
    await connectWith(w.deps, "second");
    assert.deepEqual(w.items.map((i) => i.institutionName), ["First Platypus Bank", "First Platypus Bank"], "two logins at one bank");
    assert.deepEqual(w.removed, []);

    await assert.rejects(connectWith(w.deps, "again"), (e) => e instanceof PlaidInstitutionAlreadyConnectedError && e.institutionName === "First Platypus Bank");
    assert.deepEqual(w.removed, ["access-again"], "the new Item was removed at Plaid");
    // sharing even one account would count its transactions twice
    await assert.rejects(connectWith(w.deps, "shared"), PlaidInstitutionAlreadyConnectedError);
    assert.deepEqual(w.removed, ["access-again", "access-shared"]);
    assert.equal(w.items.length, 2);
  }

  // ---- an Item Plaid can't place in an institution is not kept ---------------------------------
  {
    const w = fakeWorld({ pt1: { institution: null, accounts: [checking()] } });
    await assert.rejects(connectWith(w.deps, "pt1"), PlaidInstitutionUnknownError);
    assert.deepEqual(w.removed, ["access-pt1"]);
    assert.equal(w.items.length, 0);
  }

  // ---- a failed removal still surfaces the original error --------------------------------------
  {
    const w = fakeWorld({ pt1: { institution: "ins_1", accounts: [checking()] }, pt2: { institution: "ins_1", accounts: [checking()] } });
    await connectWith(w.deps, "pt1");
    w.deps.remove = async () => {
      throw new Error("plaid down");
    };
    const log = console.error;
    console.error = () => undefined;
    await assert.rejects(connectWith(w.deps, "pt2"), PlaidInstitutionAlreadyConnectedError);
    console.error = log;
  }

  // ---- in-flight connection is refused (double submit) -----------------------------------------
  {
    let held = false;
    const lock: ExclusiveLock = {
      async claim() {
        if (held) return false;
        held = true;
        return true;
      },
      async release() {
        held = false;
      },
    };
    const w = fakeWorld({ pt1: { institution: "ins_1", accounts: [checking()] }, pt2: { institution: "ins_2", accounts: [checking()] } });
    let unblock!: () => void;
    const gate = new Promise<void>((r) => (unblock = r));
    const slow: ConnectDeps<Stored> = { ...w.deps, exchange: async (t) => (await gate, w.deps.exchange(t)) };
    const first = runExclusive(lock, () => connectWith(slow, "pt1"));
    await assert.rejects(runExclusive(lock, () => connectWith(w.deps, "pt2")), PlaidConnectInProgressError);
    unblock();
    await first;
    assert.equal(held, false, "lock released after success");
    await runExclusive(lock, () => connectWith(w.deps, "pt2")); // free again
    assert.equal(w.items.length, 2);

    await assert.rejects(runExclusive(lock, async () => { throw new Error("x"); }), /x/);
    assert.equal(held, false, "lock released after failure");
  }

  // ---- one Item in LOGIN_REQUIRED while the other syncs ------------------------------------------
  {
    const items = [
      { id: "i1", institutionName: "Chase" },
      { id: "i2", institutionName: "Wells Fargo" },
      { id: "i3", institutionName: "Credit Union" },
    ];
    const seen: string[] = [];
    const out = await syncBanks(
      items,
      async (id) => {
        seen.push(id);
        if (id === "i1") return { outcome: "skipped", itemStatus: "LOGIN_REQUIRED", errorCode: "ITEM_LOGIN_REQUIRED" };
        if (id === "i2") return synced();
        throw new Error("Plaid transactions sync failed: ITEM_ERROR/INSTITUTION_DOWN"); // ERROR-style failure
      },
      (e) => (e as Error).message,
    );
    assert.deepEqual(seen, ["i1", "i2", "i3"], "every bank is attempted, in order");
    assert.equal(out[0].result.outcome, "skipped");
    assert.equal(out[1].result.outcome, "synced", "the healthy bank synced");
    assert.deepEqual(out[2].result, { outcome: "failed", error: "Plaid transactions sync failed: ITEM_ERROR/INSTITUTION_DOWN" });
    assert.deepEqual(out.map((o) => o.institution), ["Chase", "Wells Fargo", "Credit Union"]);
    assert.deepEqual(await syncBanks([], async () => synced(), String), []);
  }

  console.log("multi bank ok");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
