import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { AppsScriptError, callAppsScript } from "../src/lib/apps-script";
import { sendLoginEmail } from "../src/lib/email";
import { buildMonthlyReportPayload, sendMonthlyReport } from "../src/lib/report";
import { MailRefused, mailNotice, mailReport } from "../src/lib/report/mailer";

const SECRET = "SUPERSECRETSCRIPTVALUE";
const env = { APPS_SCRIPT_URL: "https://script.google.com/macros/s/ID/exec", APPS_SCRIPT_SECRET: SECRET };
const reply = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
const rec = () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response('{"ok":true}');
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

async function main() {
  // ping + login_email wire format
  const r = rec();
  await callAppsScript({ type: "ping" }, { env, fetchImpl: r.fetchImpl });
  await sendLoginEmail({ to: "a@x.com", link: "https://app.vercel.app/auth/verify?token=t", expiresMinutes: 15 }, { env, fetchImpl: r.fetchImpl });
  assert.equal(r.calls[0].url, env.APPS_SCRIPT_URL);
  assert.deepEqual(r.calls[0].body, { type: "ping", secret: SECRET });
  assert.deepEqual(r.calls[1].body, { type: "login_email", to: "a@x.com", link: "https://app.vercel.app/auth/verify?token=t", expiresMinutes: 15, secret: SECRET });

  // failures: never leak the secret or the payload
  const fails: [string, typeof fetch][] = [
    ["rejected", reply(`{"ok":false,"error":"bad ${SECRET}"}`)],
    ["web page", reply("<html>Sign in to Google</html>")],
    ["network", (async () => { throw new Error(`boom ${SECRET}`); }) as unknown as typeof fetch],
  ];
  for (const [name, fetchImpl] of fails) {
    await assert.rejects(
      () => sendLoginEmail({ to: "victim@x.com", link: "https://l/?token=TOKEN123", expiresMinutes: 15 }, { env, fetchImpl }),
      (e: Error) => {
        assert.ok(e instanceof AppsScriptError, name);
        for (const s of [SECRET, "victim@x.com", "TOKEN123"]) assert.ok(!e.message.includes(s), `${name} leaked ${s}`);
        return true;
      },
    );
  }
  await assert.rejects(() => callAppsScript({ type: "ping" }, { env: {}, fetchImpl: r.fetchImpl }), /APPS_SCRIPT_URL/);
  await assert.rejects(() => callAppsScript({ type: "ping" }, { env: { APPS_SCRIPT_URL: "u" }, fetchImpl: r.fetchImpl }), /APPS_SCRIPT_SECRET/);

  // mapper
  const biz = { name: "Yummy", ownerEmail: "o@x.com", ccEmail: "o@x.com", slug: "shop", type: "BUSINESS" as const, workbookName: "Yummy Finances" as string | null };
  const mkLine = (key: string, label: string, cents: number) => ({ key, label, cents });
  const report = {
    label: "2026-09", salesTaxInRevenue: false,
    revenue: { lines: [mkLine("total-sales", "Total Revenue/Sales", 1_050_000), mkLine("sales-returns", "Less: Sales Returns", 20_000), mkLine("discounts", "Less: Discounts and Allowances", 30_000), mkLine("other-income", "Other Income", 0)], grossRevenueCents: 1_000_000 },
    expenses: { groups: [{ name: null, lines: [mkLine("rent", "Rent", 150_000)], subtotalCents: 150_000 }, { name: "Sales/Food", lines: [mkLine("purchase", "Purchase", 300_000)], subtotalCents: 300_000 }], totalCents: 450_000 },
    netIncomeCents: 550_000,
    below: { groups: [{ name: "Other", lines: [mkLine("payments", "Payments", 10_000)], subtotalCents: 10_000 }], uncategorized: { key: "uncategorized", label: "Uncategorized", cents: 500 } },
    cashNotes: ["Cash deposit pending"], warnings: ["Unknown tender"],
  };
  const snap = { month: "2026-09", status: "LOCKED" as "LOCKED" | "DRAFT", dataJson: report as never };
  const p = buildMonthlyReportPayload(snap, biz);
  assert.equal(p.year, 2026); assert.equal(p.month, 9);
  assert.deepEqual(p.sections.map((s) => [s.key, s.subtotalCents]), [["REVENUE", 1_000_000], ["EXPENSES", 150_000], ["EXP_SALES_FOOD", 300_000], ["TOTAL_EXPENSES", 450_000], ["BELOW", 0], ["BELOW_OTHER", 10_000], ["UNCATEGORIZED", 500], ["RATIOS", 0]]);
  assert.equal(p.sections[0].subtotalLabel, "Gross Revenue");
  assert.equal(p.sections[3].header, false);
  assert.equal(p.netAfterSection, "TOTAL_EXPENSES");
  assert.deepEqual(p.lines.filter((l) => l.section === "REVENUE").map((l) => l.cents), [1_050_000, -20_000, -30_000, 0], "deductions go out negative");
  assert.equal(p.netCents, 550_000);
  assert.deepEqual(p.warnings, ["Unknown tender"]);
  assert.deepEqual(p.cashNotes, ["Cash deposit pending"]);
  assert.deepEqual(p.recipients, ["o@x.com"], "deduped");
  assert.throws(() => buildMonthlyReportPayload({ ...snap, status: "DRAFT" as const }, biz), /not locked/);
  assert.throws(() => buildMonthlyReportPayload({ ...snap, dataJson: { ...report, revenue: { ...report.revenue, lines: [mkLine("x", "x", 1.5)] } } }, biz), /malformed/);
  assert.throws(() => buildMonthlyReportPayload({ ...snap, dataJson: null }, biz), /no P&L report/);
  assert.throws(() => buildMonthlyReportPayload({ ...snap, dataJson: { sections: [] } }, biz), /no P&L report/, "the old snapshot shape is not a report");
  const r2 = rec();
  await sendMonthlyReport(snap, biz, { env, fetchImpl: r2.fetchImpl });

  // ---- the tenant gate: workbook names, script versions, personal accounts
  {
    const versioned = (scriptVersion?: number) => {
      const calls: Record<string, unknown>[] = [];
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        calls.push(body);
        return new Response(JSON.stringify(body.type === "ping" && scriptVersion ? { ok: true, scriptVersion } : { ok: true }));
      }) as unknown as typeof fetch;
      return { calls, opts: { env, fetchImpl } };
    };
    const note = { to: ["o@x.com"], subject: "s", body: "b" };
    const payload = buildMonthlyReportPayload(snap, biz);
    const llc = { slug: "other-llc", type: "BUSINESS" as const, workbookName: "Other LLC Books" };

    // the shop: no ping, its own name (or none, which the script reads as "Yummy Finances"), the test one for tests
    const s1 = versioned();
    await mailReport(biz, payload, s1.opts);
    await mailReport(biz, { ...payload, test: true }, s1.opts);
    await mailReport({ ...biz, workbookName: null }, payload, s1.opts);
    assert.deepEqual(s1.calls.map((c) => [c.type, c.workbookName]), [["monthly_report", "Yummy Finances"], ["monthly_report", "Yummy Finances TEST"], ["monthly_report", undefined]]);

    // anyone else: only with a script that knows workbookName
    for (const old of [versioned(), versioned(1)]) {
      await assert.rejects(mailReport(llc, payload, old.opts), MailRefused);
      await assert.rejects(mailNotice(llc, note, old.opts), MailRefused);
      assert.deepEqual(old.calls.map((c) => c.type), ["ping", "ping"], "nothing but the version check was sent");
    }
    const current = versioned(2);
    await mailReport(llc, payload, current.opts);
    await mailNotice(llc, note, current.opts);
    assert.deepEqual(current.calls.filter((c) => c.type !== "ping").map((c) => [c.type, c.workbookName]), [["monthly_report", "Other LLC Books"], ["notice", undefined]]);
    await assert.rejects(mailReport({ ...llc, workbookName: null }, payload, current.opts), /no report workbook name/);

    // a personal account: no call at all, not even a ping
    const quiet = versioned(2);
    const me = { slug: "me", type: "PERSONAL" as const, workbookName: "Mine" };
    for (const attempt of [() => mailReport(me, payload, quiet.opts), () => mailReport(me, { ...payload, test: true }, quiet.opts), () => mailReport(me, { ...payload, noEmail: true }, quiet.opts), () => mailNotice(me, note, quiet.opts)]) {
      await assert.rejects(attempt(), /personal account/);
    }
    assert.deepEqual(quiet.calls, []);

    // and nothing else talks to the script about a tenant
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "generated" ? [] : walk(`${dir}/${e.name}`)) : [`${dir}/${e.name}`]));
    const callers = walk("src").filter((f) => /\bcallAppsScript\b/.test(readFileSync(f, "utf8"))).sort();
    assert.deepEqual(callers, ["src/lib/apps-script.ts", "src/lib/email.ts", "src/lib/report/mailer.ts"]);
  }
  assert.equal(r2.calls[0].body.type, "monthly_report");
  assert.equal(r2.calls[0].body.secret, SECRET);
  console.log("apps-script ok");
}
main();
