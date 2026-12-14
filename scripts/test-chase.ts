// Parses the invented statements in fixtures/chase.ts and checks every row, the tie-out, and that a damaged one fails.
import assert from "node:assert/strict";
import { dedupe } from "../src/lib/statements/chase";
import { readStatement } from "../src/lib/statements/read";
import { chain, tieOut } from "../src/lib/statements/tieout";
import type { ChaseStatement } from "../src/lib/statements/types";
import { toPdf } from "./fixtures/boa";
import { allRows, buildChase, cardTotals, chasePages, DECEMBER, JANUARY_CARD, PERSONAL } from "./fixtures/chase";

async function read(pdf: Uint8Array): Promise<ChaseStatement> {
  const s = await readStatement(pdf);
  assert.ok(s.format === "chase-card");
  return s;
}
const failed = (s: ChaseStatement) => tieOut(s).checks.filter((c) => !c.ok).map((c) => c.name);
const changed = (from: string, to: string) => toPdf(chasePages(DECEMBER).map((p) => p.map((t) => (t.text === from ? { ...t, text: to } : t))), [522, 1008]);

async function main() {
  const item = { page: 1, x: 10, y: 10, width: 20, str: "A" };
  assert.equal(dedupe([item, { ...item, x: 10.3 }, { ...item, x: 11 }, { ...item, page: 2 }, { ...item, str: "B" }]).length, 4);
  console.log("ok  text drawn twice is read once");

  const dec = await read(buildChase(DECEMBER));
  assert.deepEqual([dec.periodStart, dec.periodEnd, dec.last4], ["2025-12-05", "2026-01-04", "7777"]);
  assert.deepEqual([dec.openingCents, dec.closingCents, dec.summary], [DECEMBER.previousCents, cardTotals(DECEMBER).closingCents, cardTotals(DECEMBER).summary]);
  assert.deepEqual(dec.problems, []);
  assert.deepEqual(failed(dec), []);
  assert.deepEqual(tieOut(dec).rowCounts, { credits: 2, purchases: 4, cashAdvances: 0, balanceTransfers: 0, fees: 1, interest: 1 });
  assert.equal(dec.rows.length, allRows(DECEMBER).length);
  assert.deepEqual(dec.cardTotals.map((c) => [c.cardLast4, c.printedCents]), [["7777", -282_301], ["8888", 5_000]]);
  console.log("ok  a full statement: two cardholders, a net credit, interest and a fee on a later page");

  const row = (start: string) => {
    const found = dec.rows.filter((r) => r.description.startsWith(start));
    assert.equal(found.length, 1, start);
    return found[0];
  };
  assert.deepEqual([row("Payment Thank You").amountCents, row("Payment Thank You").marked, row("Payment Thank You").description], [-300_000, true, "Payment Thank You-Mobile"]);
  assert.equal(row("EXAMPLE HARDWARE").marked, false);
  assert.equal(row("EXAMPLE HARDWARE").date, "2025-12-03");
  assert.equal(row("EXAMPLE MARKET").date, "2025-12-28");
  assert.equal(row("EXAMPLE MARKET").description, "EXAMPLE MARKET *ORDER Order Number 000-0000000");
  assert.equal(row("EXAMPLE CAFE").date, "2026-01-02");
  assert.match(row("EXAMPLE CAFE").description, /EURO 10\.00 X 1\.100000000 \(EXCHG RATE\)$/);
  console.log("ok  years across December to January, the & marker, wrapped and foreign-currency lines");

  const jan = await read(buildChase(JANUARY_CARD));
  assert.deepEqual(failed(jan), []);
  assert.equal(jan.cardTotals[0].rowsCents, -194_901);
  assert.equal(jan.rows[1].amountCents, 99);
  console.log("ok  interest inside the cardholder block counts in its total");

  assert.deepEqual(chain([jan, dec]).map((l) => l.ok), [true]);
  assert.deepEqual(chain([dec, { ...jan, openingCents: jan.openingCents + 1 }]).map((l) => l.detail), ["off by 0.01"]);
  console.log("ok  consecutive statements: new balance = next previous balance");

  const personal = await read(buildChase(PERSONAL));
  assert.deepEqual([personal.problems, failed(personal)], [[], []]);
  assert.deepEqual(personal.rows.map((r) => r.description), ["EXAMPLE HOTEL EURO 10.00 X 1.100000000 (EXCHG RATE)", "EXAMPLE AIR 0000000000000 555-0100 TX", "EXAMPLE CAFE"]);
  console.log("ok  an indented currency line; an airline ticket's flights are not part of the merchant");

  // a replaced card: the new number carries on from the old one's balance
  const renumbered = { ...jan, last4: "1111" };
  assert.deepEqual(chain([renumbered, dec]).map((l) => [l.ok, l.renumbered]), [[true, true]]);
  assert.deepEqual(chain([{ ...renumbered, openingCents: jan.openingCents + 1 }, dec]), [], "another balance is another card");
  assert.deepEqual(chain([renumbered, dec, { ...dec, last4: "2222" }]), [], "two could be the one before: neither is guessed");
  console.log("ok  a changed card number still chains");

  const off = await read(changed("120.00", "120.01"));
  assert.deepEqual(failed(off), ["rows: previous + every row = new balance", "purchases: rows = summary", "card total 1 (page 3)"]);
  assert.ok(tieOut(off).checks.every((c) => !c.detail || /0\.01/.test(c.detail)), "differences only");

  const smudged = await read(changed("12/15", "12/I5"));
  assert.equal(smudged.problems.length, 1);
  assert.ok(!/FUEL/.test(smudged.problems[0]), "problems never quote the statement");
  assert.ok(failed(smudged).includes("every line in the sections was read"));
  console.log("ok  a changed amount and an unreadable row fail");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
