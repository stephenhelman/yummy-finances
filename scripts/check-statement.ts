// npm run statements:check -- private-statements/*.pdf [--last4 1234]
// Parses real statements on this machine and says whether they tie out. Prints format, period, whether the account matches,
// row counts, pass/fail and differences: no descriptions, amounts, balances or account numbers. No database, no network.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { readStatement } from "../src/lib/statements/read";
import { chain, tieOut } from "../src/lib/statements/tieout";
import { UnknownFormat, type ParsedStatement } from "../src/lib/statements/types";

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--last4");
  const expected = at >= 0 ? args[at + 1] : undefined;
  const files = args.filter((a, i) => !a.startsWith("--") && !(at >= 0 && i === at + 1));
  if (!files.length || (at >= 0 && !/^\d{4}$/.test(expected ?? ""))) {
    console.error("usage: npm run statements:check -- private-statements/*.pdf [--last4 1234]");
    process.exit(1);
  }

  const parsed: { name: string; statement: ParsedStatement }[] = [];
  let failed = false;
  for (const file of files) {
    const name = basename(file);
    console.log(`\n${name}`);
    let statement: ParsedStatement;
    try {
      statement = await readStatement(readFileSync(file));
    } catch (e) {
      failed = true;
      // only our own messages: anything else could quote the file
      console.log(`  FAIL  ${e instanceof UnknownFormat ? e.message : `could not be read (${e instanceof Error ? e.name : "unknown error"})`}`);
      continue;
    }
    parsed.push({ name, statement });
    const result = tieOut(statement);
    const last4 = statement.headersMatch && (!expected || statement.last4 === expected);
    console.log(`  format ${statement.format}, period ${statement.periodStart} to ${statement.periodEnd}, last-4 match: ${last4 ? "yes" : "no"}`);
    const printed: Partial<Record<string, number>> = statement.format === "boa-checking" ? statement.printedCounts : {};
    console.log(`  rows: ${Object.entries(result.rowCounts).map(([k, n]) => `${k} ${n}${printed[k] === undefined ? "" : ` (printed ${printed[k]})`}`).join(", ")}`);
    if (statement.format === "boa-checking" && statement.printedDebitCount !== undefined) console.log(`  debits (withdrawals + checks + fees) printed: ${statement.printedDebitCount}`);
    if (statement.format === "chase-card") console.log(`  cardholder totals checked: ${statement.cardTotals.length}`);
    for (const c of [...result.checks, ...result.extra]) if (!c.ok) console.log(`  FAIL  ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
    for (const c of result.extra) if (c.ok) console.log(`  ok    ${c.name}`);
    console.log(`  tie-out: ${result.ok ? "PASS" : "FAIL"} (${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks)`);
    if (!result.ok || !last4) failed = true;
  }

  const links = chain(parsed.map((p) => p.statement));
  if (links.length) console.log("\nconsecutive statements (ending or new balance = next beginning or previous balance)");
  const nameOf = (s: ParsedStatement) => parsed.find((p) => p.statement === s)!.name;
  for (const link of links) {
    console.log(`  ${link.ok ? "PASS" : "FAIL"}  ${nameOf(link.from)} -> ${nameOf(link.to)}${link.detail ? `: ${link.detail}` : ""}`);
    if (!link.ok) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

main();
