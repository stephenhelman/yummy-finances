// Masks a statement's text so its layout can be shared without its contents. It works as an ALLOWLIST: every digit becomes 9
// and every letter becomes x / X, except letters inside bank boilerplate listed here. Anything not listed stays hidden, so a
// header missing from the list shows up as x's, never the other way round. Positions, punctuation and lengths are kept.
import { toLines, type Extracted, type TextItem } from "@/lib/statements/extract";

/** Kept wherever they appear in a line: wording the bank prints on every statement. Several words, or an unmistakable token. */
const PHRASES = [
  // Bank of America checking and savings
  "Bank of America", "Business Advantage", "Account number", "Account summary", "Beginning balance on", "Beginning balance",
  "Ending balance on", "Ending balance", "Deposits and other credits", "Deposits and other additions", "Withdrawals and other debits",
  "Withdrawals and other subtractions", "ATM and debit card subtractions", "Other subtractions", "Service fees", "Daily ledger balances",
  "Daily balances", "Average ledger balance", "Card account #", "Subtotal for card account", "Check #", "continued on the next page",
  // Chase credit card
  "Opening/Closing Date", "Statement Date", "Payment Due Date", "Minimum Payment Due", "New Balance", "Previous Balance",
  "Account Activity", "Payment, Credits", "Payments and Other Credits", "Cash Advances", "Balance Transfers", "Fees Charged",
  "Interest Charged", "Credit Access Line", "Credit Limit", "Available Credit", "Date of Transaction", "Transaction Date",
  "Merchant Name or Transaction Description", "$ Amount", "Transactions This Cycle", "Including Payments Received",
  "Total fees charged in", "Total interest charged in", "Totals Year-to-Date", "Year-to-Date", "Exchg Rate", "Order Number",
  "Interest Charge Calculation", "Annual Percentage Rate",
  // the fixed parts of a descriptor (never the names or numbers around them)
  "Online Banking transfer to", "Online Banking transfer from", "Online Banking payment to", "Zelle payment to", "Zelle payment from",
  "Payment Thank You", "AUTOMATIC PAYMENT", "CHECKCARD", "CKCD", "DES:", "INDN:", "CO ID:", "ID:", "Conf#", "Confirmation#",
];

/** Kept only when they are the whole piece of text: column headers and section titles of one word. */
const WHOLE = new Set(
  ["date", "description", "amount", "checks", "deposits", "withdrawals", "payments", "payment", "purchases", "purchase", "credits", "fees", "interest", "total", "subtotal", "balance", "number", "summary", "continued"],
);

const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s*");
// not inside a longer word. "Total …" and "… - continued" belong to the header they wrap
const edge = (p: string) => `${/^[\p{L}\p{N}]/u.test(p) ? "(?<![\\p{L}\\p{N}])" : ""}${esc(p)}${/[\p{L}\p{N}]$/u.test(p) ? "(?![\\p{L}\\p{N}])" : ""}`;
const KEEP = [
  new RegExp(`(?:(?<![\\p{L}])Total\\s+)?(?:${[...PHRASES].sort((a, b) => b.length - a.length).map(edge).join("|")})(?:\\s*-\\s*continued)?`, "giu"),
  /(?<!\p{L})Page(?=\s*\d+\s*of\s*\d+)/giu,
  /(?<=(?<!\p{L})Page\s*\d+\s*)of(?=\s*\d)/giu,
  // the statement period: "for November 1, 2025 to November 30, 2025"
  new RegExp(`(?<!\\p{L})(?:${MONTHS})(?=\\s*\\d{1,2},\\s*\\d{4})`, "giu"),
  new RegExp(`(?<!\\p{L})(?:for|to|through)(?=\\s*(?:${MONTHS})\\s*\\d{1,2},\\s*\\d{4})`, "giu"),
];

function maskChar(c: string, keep: boolean): string {
  if (/\p{N}/u.test(c)) return "9"; // digits are never kept, even inside a listed phrase
  if (/\p{L}/u.test(c)) return keep ? c : /\p{Lu}/u.test(c) ? "X" : "x";
  return /[\x20-\x7e–—•·®©™†‡’‘“”]/.test(c) ? c : "?";
}

/** The line's items with their text masked. Phrases are matched on the joined line, so a header split in pieces still counts. */
export function maskLine(line: readonly TextItem[]): TextItem[] {
  let text = "";
  const starts: number[] = [];
  line.forEach((item, i) => {
    const prev = line[i - 1];
    if (prev && item.x - (prev.x + prev.width) > 1 && !/\s$/.test(text) && !/^\s/.test(item.str)) text += " ";
    starts.push(text.length);
    text += item.str;
  });
  const kept = new Array<boolean>(text.length).fill(false);
  for (const re of KEEP) for (const m of text.matchAll(re)) kept.fill(true, m.index, m.index + m[0].length);
  return line.map((item, i) => {
    const whole = WHOLE.has(item.str.trim().toLowerCase().replace(/\s*[:*]$/, ""));
    let str = "";
    for (let j = 0; j < item.str.length; j++) str += maskChar(item.str[j], whole || kept[starts[i] + j]);
    return { ...item, str };
  });
}

/** The whole document, masked, as text: one row per printed line with each piece's left and right edge. */
export function maskedReport(doc: Extracted, pages?: { from: number; to: number }): string {
  const n = (v: number) => v.toFixed(1);
  const out = [`pages: ${doc.pages.length}, text items: ${doc.items.length}`];
  let page = 0;
  for (const line of toLines(doc.items)) {
    const p = line[0].page;
    if (pages && (p < pages.from || p > pages.to)) continue;
    if (p !== page) {
      page = p;
      out.push("", `== page ${p} (${n(doc.pages[p - 1].width)} x ${n(doc.pages[p - 1].height)})`);
    }
    out.push(`y${n(line[0].y)} | ${maskLine(line).map((i) => `${n(i.x)}-${n(i.x + i.width)} ${JSON.stringify(i.str)}`).join(" | ")}`);
  }
  return out.join("\n") + "\n";
}
