// npm run statements:check -- private-statements/*.pdf [--last4 1234[,5678]] [--masked 3,4]
// Parses real statements on this machine and says whether they tie out. Prints format, period, whether the account matches,
// row counts, pass/fail and differences (each account of a file on its own): no descriptions, amounts, balances or account numbers. No database, no network.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { extractItems, toLines } from "../src/lib/statements/extract";
import { maskLine } from "../src/lib/statements/mask";
import { readStatementFile } from "../src/lib/statements/read";
import { chain, tieOut } from "../src/lib/statements/tieout";
import { UnknownFormat, type ParsedStatement } from "../src/lib/statements/types";

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--last4");
  const expected = at >= 0 ? args[at + 1] : undefined;
  // the layout of some pages, masked as statements:mask does it: to see why a line was not understood
  const show = args.indexOf("--masked");
  const pages = show >= 0 ? (args[show + 1] ?? "").split(",").map(Number) : [];
  const files = args.filter((a, i) => !a.startsWith("--") && !(at >= 0 && i === at + 1) && !(show >= 0 && i === show + 1));
  if (!files.length || (at >= 0 && !/^\d{4}(,\d{4})*$/.test(expected ?? ""))) {
    console.error("usage: npm run statements:check -- private-statements/*.pdf [--last4 1234[,5678]]");
    process.exit(1);
  }

  const parsed: { name: string; statement: ParsedStatement }[] = [];
  let failed = false;
  for (const file of files) {
    const fileName = basename(file);
    console.log(`\n${fileName}`);
    if (pages.length) {
      const doc = await extractItems(readFileSync(file));
      for (const line of toLines(doc.items.filter((i) => pages.includes(i.page)))) console.log(`  p${line[0].page} y${line[0].y.toFixed(1)} | ${maskLine(line).map((i) => `${i.x.toFixed(0)}-${(i.x + i.width).toFixed(0)} ${JSON.stringify(i.str)}`).join(" | ")}`);
    }
    let statements: ParsedStatement[];
    try {
      statements = (await readStatementFile(readFileSync(file))).statements;
    } catch (e) {
      failed = true;
      // only our own messages: anything else could quote the file
      console.log(`  FAIL  ${e instanceof UnknownFormat ? e.message : `could not be read (${e instanceof Error ? e.name : "unknown error"})`}`);
      continue;
    }
    for (const [i, statement] of statements.entries()) {
    if (statements.length > 1) console.log(`  -- account ${i + 1} of ${statements.length}`);
    parsed.push({ name: statements.length > 1 ? `${fileName} [account ${i + 1}]` : fileName, statement });
    const result = tieOut(statement);
    const last4 = statement.headersMatch && (!expected || expected.split(",").includes(statement.last4));
    console.log(`  format ${statement.format}, period ${statement.periodStart} to ${statement.periodEnd}, last-4 match: ${last4 ? "yes" : "no"}`);
    const printed: Partial<Record<string, number>> = statement.format === "boa-checking" ? statement.printedCounts : {};
    console.log(`  rows: ${Object.entries(result.rowCounts).map(([k, n]) => `${k} ${n}${printed[k] === undefined ? "" : ` (printed ${printed[k]})`}`).join(", ")}`);
    if (statement.format === "boa-checking" && statement.printedDebitCount !== undefined) console.log(`  debits (withdrawals + checks + fees) printed: ${statement.printedDebitCount}`);
    if (statement.format === "chase-checking") console.log(`  card purchases with their own date: ${statement.rows.filter((r) => r.txnDate).length}; in the first page's table: ${statement.table ? "yes" : "no"}`);
    if (statement.format === "chase-card") console.log(`  cardholder totals checked: ${statement.cardTotals.length}`);
    for (const c of [...result.checks, ...result.extra]) if (!c.ok) console.log(`  FAIL  ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
    for (const c of result.extra) if (c.ok) console.log(`  ok    ${c.name}`);
    console.log(`  tie-out: ${result.ok ? "PASS" : "FAIL"} (${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks)`);
    if (!result.ok || !last4) failed = true;
    }
  }

  const links = chain(parsed.map((p) => p.statement));
  if (links.length) console.log("\nconsecutive statements (ending or new balance = next beginning or previous balance)");
  const nameOf = (s: ParsedStatement) => parsed.find((p) => p.statement === s)!.name;
  for (const link of links) {
    console.log(`  ${link.ok ? "PASS" : "FAIL"}  ${nameOf(link.from)} -> ${nameOf(link.to)}${link.detail ? `: ${link.detail}` : ""}${link.renumbered ? " (the number changed)" : ""}`);
    if (!link.ok) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

main();
