// The bootstrap of users, memberships and bank ownership, against a throwaway database built from the real migrations.
import assert from "node:assert/strict";
import { POST } from "../src/app/api/admin/bootstrap-tenants/route";
import { BootstrapRefused, bootstrapTenants } from "../src/lib/system/bootstrap-tenants";
import { tenantHarness } from "./lib/tenant-harness";

const ADMIN = "admin@example.test";
const OWNER = "owner@example.test";
const allowed = [ADMIN, OWNER];
const BODY = { platformAdminEmail: ADMIN, ownerEmail: OWNER };
const none = { created: 0, updated: 0, unchanged: 0, wouldChange: 0 };

async function main() {
  const h = await tenantHarness();
  const { client, shop, other } = h;
  const run = (body: unknown) => bootstrapTenants(client, body, { allowed, actor: "boot-test" });
  const state = async () => ({
    users: await client.user.findMany({ orderBy: { email: "asc" }, select: { email: true, isPlatformAdmin: true } }),
    memberships: (await client.membership.findMany({ include: { user: true, business: true } })).map((m) => `${m.business.slug} ${m.user.email} ${m.role}`).sort(),
    items: (await client.plaidItem.findMany({ include: { ownerUser: true, business: true } })).map((i) => `${i.business!.slug} ${i.ownerUser?.email ?? "-"}`).sort(),
    audits: await client.auditLog.count({ where: { actor: "boot-test" } }),
  });
  try {
    // ---- refusals write nothing
    const refused = (body: unknown, message: RegExp) =>
      assert.rejects(run(body), (e: unknown) => e instanceof BootstrapRefused && message.test(e.message) && !e.message.includes("@"));
    await refused({ ...BODY, ownerEmail: "stranger@example.test" }, /ownerEmail is not in ADMIN_USER_EMAILS/);
    await refused({ ...BODY, platformAdminEmail: "stranger@example.test" }, /platformAdminEmail is not in/);
    await refused({ ownerEmail: OWNER }, /platformAdminEmail is required/);
    await refused({ platformAdminEmail: ADMIN, ownerEmail: ADMIN.toUpperCase() }, /different people/);
    await refused({ ...BODY, force: "true" }, /force must be/);
    await refused(null, /required/);
    await client.business.update({ where: { id: shop.id }, data: { slug: "renamed" } });
    await refused(BODY, /no "shop" tenant/);
    await client.business.update({ where: { id: shop.id }, data: { slug: "shop" } });
    const empty = await state();
    assert.deepEqual([empty.users, empty.memberships, empty.audits], [[], [], 0]);

    // ---- first run (addresses are lowercased)
    assert.deepEqual(await run({ platformAdminEmail: ` ${ADMIN.toUpperCase()} `, ownerEmail: OWNER }), {
      force: false,
      users: { ...none, created: 2 },
      memberships: { ...none, created: 2 },
      plaidItems: { ...none, updated: 1 },
    });
    const first = await state();
    assert.deepEqual(first, {
      users: [{ email: ADMIN, isPlatformAdmin: true }, { email: OWNER, isPlatformAdmin: false }],
      memberships: [`shop ${ADMIN} ADMIN`, `shop ${OWNER} OWNER`],
      items: ["other-llc -", `shop ${OWNER}`], // the other tenant's bank is not touched
      audits: 5,
    });
    assert.equal(await client.auditLog.count({ where: { businessId: other.id, actor: "boot-test" } }), 0);

    // ---- second run changes nothing
    const same = { force: false, users: { ...none, unchanged: 2 }, memberships: { ...none, unchanged: 2 }, plaidItems: { ...none, unchanged: 1 } };
    assert.deepEqual(await run(BODY), same);
    assert.deepEqual(await state(), first);

    // ---- what differs is reported, and changed only with force
    const swapped = { platformAdminEmail: OWNER, ownerEmail: ADMIN };
    assert.deepEqual(await run(swapped), {
      force: false,
      users: { ...none, wouldChange: 2 },
      memberships: { ...none, wouldChange: 2 },
      plaidItems: { ...none, wouldChange: 1 },
    });
    assert.deepEqual(await state(), first);
    assert.deepEqual(await run({ ...swapped, force: true }), {
      force: true,
      users: { ...none, updated: 2 },
      memberships: { ...none, updated: 2 },
      plaidItems: { ...none, updated: 1 },
    });
    const forced = await state();
    assert.deepEqual(forced.memberships, [`shop ${ADMIN} OWNER`, `shop ${OWNER} ADMIN`]);
    assert.deepEqual(forced.items, ["other-llc -", `shop ${ADMIN}`]);
    assert.equal(forced.audits, 10);
    await run({ ...BODY, force: true });

    // ---- the route
    process.env.CRON_SECRET = "c".repeat(32);
    process.env.ADMIN_USER_EMAILS = allowed.join(",");
    const call = (body: string, secret = process.env.CRON_SECRET) =>
      POST(new Request("http://localhost/api/admin/bootstrap-tenants", { method: "POST", headers: { authorization: `Bearer ${secret}` }, body }));
    assert.equal((await call(JSON.stringify(BODY), "wrong")).status, 401);
    assert.equal((await call("not json")).status, 400);
    const ok = await call(JSON.stringify(BODY));
    assert.equal(ok.status, 200);
    const text = await ok.text();
    assert.deepEqual(JSON.parse(text), { ok: true, ...same });
    assert.ok(!text.includes("@"), "no address in the response");
  } finally {
    await h.close();
  }
  console.log("ok  bootstrap: refusals, first run, idempotent second run, force, route");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
