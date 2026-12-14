// The statement masking: nothing but listed bank wording survives. Everything here is invented; the PDF is built in the test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { extractItems, type TextItem } from "../src/lib/statements/extract";
import { maskLine, maskedReport } from "../src/lib/statements/mask";

const item = (str: string, x = 0, width = str.length * 5): TextItem => ({ page: 1, x, y: 700, width, str });
const mask = (...line: TextItem[]) => maskLine(line).map((i) => i.str);
const one = (s: string) => mask(item(s))[0];

assert.equal(one("Beginning balance on November 1, 2025"), "Beginning balance on November 9, 9999");
assert.equal(one("for October 15, 2025 to November 14, 2025"), "for October 99, 9999 to November 99, 9999");
assert.equal(one("Total deposits and other credits"), "Total deposits and other credits");
assert.equal(one("Withdrawals and other debits - continued"), "Withdrawals and other debits - continued");
assert.equal(one("Zelle payment to Jordan Example Conf# a1b2c3"), "Zelle payment to Xxxxxx Xxxxxxx Conf# x9x9x9");
assert.equal(one("ACME PAYROLL DES:DIRECT DEP ID:12345 INDN:PAT SAMPLE CO ID:99887"), "XXXX XXXXXXX DES:XXXXXX XXX ID:99999 INDN:XXX XXXXXX CO ID:99999");
assert.equal(one("CHECKCARD 1109 NEW BALANCE STORE 4411"), "CHECKCARD 9999 NEW BALANCE XXXXX 9999", "a listed phrase keeps only itself, even inside a merchant name");
assert.equal(one("Account number: 4833 1122 9876"), "Account number: 9999 9999 9999");
assert.equal(one("123 Maple Street, Springfield, TX 79900"), "999 Xxxxx Xxxxxx, Xxxxxxxxxxx, XX 99999");
assert.equal(one("Peña Núñez"), "Xxxx Xxxxx", "letters outside A-Z are letters");
assert.equal(one("May Fields"), "Xxx Xxxxxx", "a month is kept only as a date");
assert.equal(one("PAYMENT TO CASEY"), "XXXXXXX XX XXXXX");
assert.equal(one("Date"), "Date", "a column header on its own");
assert.equal(one("Date Night Cafe"), "Xxxx Xxxxx Xxxx", "but not the same word inside a description");
assert.equal(one("Infidel Kidney"), "Xxxxxxx Xxxxxx", "ID: and the like only as whole words");
assert.deepEqual(mask(item("Daily ledger", 0, 60), item("balances", 64, 40)), ["Daily ledger", "balances"], "a header split in two");
assert.deepEqual(mask(item("11/03/25", 0), item("Riley Customer", 60), item("-1,234.56", 300)), ["99/99/99", "Xxxxx Xxxxxxxx", "-9,999.99"]);

/** The smallest PDF that holds some lines of text. */
function pdf(lines: string[]): Uint8Array {
  const content = lines.map((l, i) => `BT /F1 10 Tf 40 ${740 - i * 14} Td (${l.replace(/[()\\]/g, "\\$&")}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

async function main() {
  const doc = await extractItems(pdf(["Account summary", "11/03/25 Riley Customer 1,234.56"]));
  assert.equal(doc.pages.length, 1);
  assert.equal(doc.items.length, 2);
  const report = maskedReport(doc);
  assert.match(report, /"Account summary"/);
  assert.match(report, /"99\/99\/99 Xxxxx Xxxxxxxx 9,999\.99"/);
  assert.doesNotMatch(report, /Riley|Customer|1,234/);
  // the script refuses a statement left where git would pick it up
  assert.throws(() => execFileSync("npx", ["tsx", "scripts/mask-statement.ts", "statement.pdf"], { stdio: "pipe" }), /private-statements/);
  console.log("ok  statement masking: only bank wording survives");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
