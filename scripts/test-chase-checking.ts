// Parses the invented statements in fixtures/chase-checking.ts: several accounts in one file, every row and date, the
// tie-out, and that a damaged one fails.
import assert from "node:assert/strict";
import { readStatement, readStatementFile } from "../src/lib/statements/read";
import { chain, tieOut } from "../src/lib/statements/tieout";
import { UnknownFormat, type ChaseCheckingStatement } from "../src/lib/statements/types";
import { toPdf } from "./fixtures/boa";
import { buildChaseChecking, CHECKING_DEC, CHECKING_JAN, checkingPages, summaryOf } from "./fixtures/chase-checking";

async function read(pdf: Uint8Array): Promise<ChaseCheckingStatement[]> {
  const { statements } = await readStatementFile(pdf);
  return statements.map((s) => {
    assert.ok(s.format === "chase-checking");
    return s;
  });
}
const failed = (s: ChaseCheckingStatement) => tieOut(s).checks.filter((c) => !c.ok).map((c) => c.name);
const changed = (from: string, to: string) => toPdf(checkingPages(CHECKING_DEC).map((p) => p.map((t) => (t.text === from ? { ...t, text: to } : t))));

async function main() {
  const dec = await read(buildChaseChecking(CHECKING_DEC));
  assert.equal(dec.length, 2);
  const [checking, savings] = dec;
  assert.deepEqual([checking.periodStart, checking.periodEnd, checking.last4, checking.accountName], ["2025-12-09", "2026-01-09", "3333", "CHASE EXAMPLE BUSINESS CHECKING"]);
  assert.deepEqual([checking.openingCents, checking.closingCents], [1_000_000, summaryOf(CHECKING_DEC.accounts[0]).closingCents]);
  assert.deepEqual([checking.problems, failed(checking), checking.headersMatch], [[], [], true]);
  assert.deepEqual(tieOut(checking).rowCounts, { deposits: 4, checks: 2, card: 4, electronic: 2, other: 0, fees: 1 });
  assert.deepEqual(tieOut(checking).extra.map((c) => c.ok), [true], "daily ending balance");
  assert.ok(!JSON.stringify(dec).includes("000000111113333"), "the full account number does not leave the parser");
  assert.deepEqual([savings.last4, savings.rows, savings.openingCents, savings.closingCents, failed(savings)], ["4444", [], 500, 500, []]);
  console.log("ok  two accounts in one file, sections over a page break, an account with no activity");

  const row = (start: string) => {
    const found = checking.rows.filter((r) => r.description.startsWith(start));
    assert.equal(found.length, 1, start);
    return found[0];
  };
  const dated = (start: string) => [row(start).date, row(start).txnDate, row(start).amountCents];
  assert.deepEqual(dated("Card Purchase 12/08"), ["2025-12-10", "2025-12-08", 4_599]);
  assert.deepEqual(dated("Card Purchase With Pin"), ["2026-01-02", "2025-12-31", 6_000]);
  assert.deepEqual(dated("Recurring Card Purchase"), ["2026-01-05", "2026-01-04", 1_500]);
  assert.equal(row("Recurring Card Purchase").description, "Recurring Card Purchase 01/04 Example Software 555-0100 CA Card 0000");
  assert.deepEqual(dated("Card Purchase Return"), ["2026-01-05", "2026-01-03", -500], "money in");
  assert.deepEqual(dated("ATM Withdrawal"), ["2026-01-06", undefined, 20_000]);
  assert.deepEqual(dated("Example Pay"), ["2025-12-10", undefined, -250_000]);
  assert.deepEqual([row("Check 1001").date, row("Check 1001").checkNumber, row("Check 1001").amountCents], ["2025-12-15", "1001", 45_000]);
  console.log("ok  signs from the section, years across December to January, a card purchase's own date, wrapped lines, checks");

  const jan = await read(buildChaseChecking(CHECKING_JAN));
  assert.deepEqual(jan.map(failed), [[], []]);
  assert.deepEqual(jan[1].rows.map((r) => [r.section, r.date, r.amountCents, r.balanceCents]), [["detail", "2026-01-15", -48_000, 48_500], ["detail", "2026-02-02", 47_500, 1_000]]);
  assert.deepEqual(chain([...jan, ...dec]).map((l) => [l.from.last4, l.ok]), [["3333", true], ["4444", true]]);
  assert.deepEqual(chain([savings, { ...jan[1], openingCents: 501 }]).map((l) => l.detail), ["off by 0.01"]);
  console.log("ok  a transaction detail table with a running balance; consecutive statements chain per account");

  await assert.rejects(readStatement(buildChaseChecking(CHECKING_DEC)), UnknownFormat, "not one account");
  const [off] = await read(changed("$45.99", "$45.98"));
  assert.deepEqual(failed(off), ["rows: beginning + every row = ending", "card: rows = summary", "card: rows = section total"]);
  assert.ok(tieOut(off).checks.every((c) => !c.detail || /0\.01/.test(c.detail)), "differences only");
  const [smudged] = await read(changed("12/29", "12/Z9"));
  assert.equal(smudged.problems.length, 1);
  assert.ok(!/Landlord/.test(smudged.problems[0]), "problems never quote the statement");
  assert.ok(failed(smudged).includes("every line in the sections was read"));
  const table = await read(toPdf(checkingPages(CHECKING_DEC).map((p, i) => (i ? p : p.map((t) => (t.text === "$5.00" ? { ...t, text: "$5.01" } : t))))));
  assert.ok(failed(table[1]).some((n) => n.startsWith("first page:")), "the first page's table disagrees with the account");
  console.log("ok  a changed amount, an unreadable row and a first page that disagrees fail");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
