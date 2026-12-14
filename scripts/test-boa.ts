// Parses the invented statements in fixtures/boa.ts and checks every row, the tie-out, and that a damaged one fails.
import assert from "node:assert/strict";
import { readStatement } from "../src/lib/statements/read";
import { chain, tieOut } from "../src/lib/statements/tieout";
import { UnknownFormat, type BoaStatement } from "../src/lib/statements/types";
import { boaPages, buildBoa, FEBRUARY, JANUARY, toPdf, totals, type Fixture } from "./fixtures/boa";

async function read(pdf: Uint8Array): Promise<BoaStatement> {
  const s = await readStatement(pdf);
  assert.ok(s.format === "boa-checking");
  return s;
}
const failed = (s: BoaStatement) => tieOut(s).checks.filter((c) => !c.ok).map((c) => c.name);

async function main() {
  const jan = await read(buildBoa(JANUARY));
  assert.deepEqual([jan.periodStart, jan.periodEnd, jan.last4, jan.headersMatch], ["2023-01-01", "2023-01-31", "2222", true]);
  assert.deepEqual([jan.openingCents, jan.closingCents, jan.summary], [JANUARY.openingCents, totals(JANUARY).closingCents, totals(JANUARY).summary]);
  assert.deepEqual(failed(jan), []);
  assert.deepEqual(tieOut(jan).rowCounts, { deposits: 4, withdrawals: 7, checks: 3, fees: 2 });
  assert.deepEqual(jan.problems, []);
  assert.equal(tieOut(jan).extra[0].ok, true, "daily ledger balances");
  assert.equal(jan.cardSubtotals.length, 2);

  const row = (start: string) => {
    const found = jan.rows.filter((r) => r.description.startsWith(start));
    assert.equal(found.length, 1, start);
    return found[0];
  };
  // our sign: money out is positive
  assert.equal(row("PAYOUTCO").amountCents, -250_000);
  assert.equal(row("PAYOUTCO").description, "PAYOUTCO DES:TRANSFER ID:0001 XX CO ID:9990001111 CCD");
  assert.equal(row("WIRE IN").description, "WIRE IN FROM EXAMPLE FOODS SEQ 000000 INVOICE 12/30/22 1,500.00 ORIG EXAMPLE FOODS INC /BNFD/ID-0-000-0");
  assert.equal(row("CHECKCARD 0109").amountCents, 8_912);
  assert.equal(row("CHECKCARD 0109").section, "withdrawals");
  assert.deepEqual(jan.rows.filter((r) => r.section === "checks").map((r) => [r.checkNumber, r.date, r.amountCents]), [["1001", "2023-01-09", 1_000], ["1003", "2023-01-11", 225_000], ["1004", "2023-01-24", 7_550]]);
  console.log("ok  a full statement: sections across pages, wrapped lines, cards, checks, fees, ledger");

  const onePage = await read(buildBoa(JANUARY, 100));
  assert.deepEqual(onePage.rows.map((r) => ({ ...r, page: 0 })), jan.rows.map((r) => ({ ...r, page: 0 })));
  console.log("ok  the same rows however the pages break");

  const feb = await read(buildBoa(FEBRUARY));
  assert.deepEqual(failed(feb), []);
  assert.deepEqual(tieOut(feb).rowCounts, { deposits: 1, withdrawals: 1, checks: 1, fees: 0 });
  console.log("ok  no fees: no fee table and no total needed");

  assert.deepEqual(chain([feb, jan]).map((l) => l.ok), [true]);
  assert.deepEqual(chain([jan, { ...feb, openingCents: feb.openingCents + 1 }]).map((l) => l.detail), ["off by 0.01"]);
  assert.equal(chain([jan, { ...feb, periodStart: "2023-03-01" }])[0].ok, false);
  assert.deepEqual(chain([jan, { ...feb, last4: "9999" }]), []);
  console.log("ok  consecutive statements");

  // one row's amount changed by a cent, the printed totals left alone
  const wrong = boaPages(JANUARY).map((p) => p.map((t) => (t.text === "-3,000.00" ? { ...t, text: "-3,000.01" } : t)));
  const off = await read(toPdf(wrong));
  assert.equal(tieOut(off).ok, false);
  assert.deepEqual(failed(off), ["rows: beginning + every row = ending", "withdrawals: rows = summary", "withdrawals: rows = section total"]);
  assert.ok(tieOut(off).checks.every((c) => !c.detail || /0\.01/.test(c.detail)), "differences only");

  // a row the parser cannot read is reported, not skipped quietly
  const smudged = boaPages(JANUARY).map((p) => p.map((t) => (t.text === "01/06/23" ? { ...t, text: "01/O6/23" } : t)));
  const unread = await read(toPdf(smudged));
  assert.equal(unread.problems.length, 1);
  assert.ok(!/LANDLORD/.test(unread.problems[0]), "problems never quote the statement");
  assert.ok(failed(unread).includes("every line in the sections was read"));

  const other = boaPages(JANUARY).map((p, i) => (i < 2 ? p : p.map((t) => (t.text.startsWith("Account #") ? { ...t, text: "Account # 0000 1111 7777" } : t))));
  assert.equal((await read(toPdf(other))).headersMatch, false);
  console.log("ok  a changed amount, an unreadable row and another account's page all fail");

  const stray: Fixture = { ...FEBRUARY, deposits: [{ date: "01/30/23", text: "LATE", cents: 180_000 }] };
  assert.ok((await read(buildBoa(stray))).problems.some((p) => /outside the statement period/.test(p)));
  await assert.rejects(readStatement(toPdf([[{ x: 36, y: 700, text: "Some other bank, Account summary" }]])), UnknownFormat);
  await assert.rejects(readStatement(toPdf([[]])), /scan/);
  console.log("ok  dates outside the period, other documents and scans are refused");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
