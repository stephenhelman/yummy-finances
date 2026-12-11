// The Clover sync against a throwaway database built from the real migrations, with a fake Clover. Two tenants are given the
// SAME Clover ids on purpose: ids are unique per tenant, and a re-run changes nothing.
import assert from "node:assert/strict";
import type { CloverClient } from "../src/lib/clover/client";
import { MONTH, tenantHarness, type SeededTenant } from "./lib/tenant-harness";

const at = Date.parse(`${MONTH}-12T18:00:00Z`);

/** One tender, one order, one payment and one refund of it. */
function fakeClover(amount: number) {
  const data = {
    tenders: [{ id: "T1", label: "Cash", labelKey: "com.clover.tender.cash" }],
    payments: [{ id: "P1", result: "SUCCESS", amount, taxAmount: 0, createdTime: at, tender: { id: "T1" }, order: { id: "O1" } }],
    refunds: [{ id: "R1", status: "SUCCESS", amount: 100, createdTime: at, payment: { id: "P1", tender: { id: "T1" } } }],
    orders: [{ id: "O1", createdTime: at, lineItems: { elements: [{ price: amount }] } }],
  };
  const within = (rows: { createdTime: number }[], start: number, end: number) => rows.filter((r) => r.createdTime >= start && r.createdTime < end);
  return {
    getMerchantProperties: async () => ({ timezone: "America/Denver" }),
    getAll: async () => data.tenders,
    listPayments: async (s: number, e: number) => within(data.payments, s, e),
    listRefunds: async (s: number, e: number) => within(data.refunds, s, e),
    listOrders: async (s: number, e: number) => within(data.orders, s, e),
    getPage: async () => [],
  } as unknown as CloverClient;
}

async function main() {
  const h = await tenantHarness();
  try {
    // imported after the harness has put its client where src/lib/db looks
    const { syncCloverMonth } = await import("../src/lib/clover/sync");
    const { systemScope } = await import("../src/lib/system/scope");
    const { client, shop: a, other: b } = h;
    const run = async (t: SeededTenant, amount: number) => {
      const report = await syncCloverMonth(systemScope(t.id, client).db, { businessId: t.id, timezone: "America/Denver", month: MONTH, client: fakeClover(amount), lookbackMonths: 0, now: new Date(`${MONTH}-20T00:00:00Z`) });
      const m = report.months[0];
      return { report, counts: [m.payments, m.refunds, m.orders].map((x) => [x!.created, x!.updated, x!.unchanged]) };
    };
    const rows = async (t: SeededTenant) => {
      const where = { businessId: t.id, cloverId: { in: ["T1", "P1", "R1", "O1"] } };
      return {
        tenders: await client.cloverTender.findMany({ where }),
        payments: await client.cloverPayment.findMany({ where }),
        refunds: await client.cloverRefund.findMany({ where }),
        orders: await client.cloverOrder.findMany({ where }),
      };
    };

    const first = await run(a, 1_000);
    assert.deepEqual(first.counts, [[1, 0, 0], [1, 0, 0], [1, 0, 0]]);
    assert.equal(first.report.refundsLinked, 1);
    const stored = JSON.stringify(await rows(a));

    // again: nothing created, nothing updated, nothing rewritten
    const again = await run(a, 1_000);
    assert.deepEqual(again.counts, [[0, 0, 1], [0, 0, 1], [0, 0, 1]]);
    assert.equal(JSON.stringify(await rows(a)).replace(/"updatedAt":"[^"]+"/g, ""), stored.replace(/"updatedAt":"[^"]+"/g, ""), "a re-run changes no row (tender upserts aside)");

    // the same ids at another tenant are that tenant's own rows
    const second = await run(b, 2_000);
    assert.deepEqual(second.counts, [[1, 0, 0], [1, 0, 0], [1, 0, 0]]);
    assert.equal(second.report.refundsLinked, 1);
    const theirs = JSON.stringify(await rows(a));

    // a change updates the syncing tenant's row only
    const changed = await run(b, 2_500);
    assert.deepEqual(changed.counts, [[0, 1, 0], [0, 0, 1], [0, 1, 0]]);
    assert.equal((await rows(b)).payments[0].amountCents, 2_500);
    assert.equal(JSON.stringify(await rows(a)), theirs);

    for (const t of [a, b]) {
      const r = await rows(t);
      assert.deepEqual(Object.values(r).map((x) => x.length), [1, 1, 1, 1], t.name);
      assert.equal(r.refunds[0].paymentId, r.payments[0].id, "the refund links to its own tenant's payment");
    }
    console.log("ok  Clover sync: re-runs change nothing; two tenants can hold the same Clover ids");
  } finally {
    await h.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
