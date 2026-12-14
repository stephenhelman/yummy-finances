// Chase checking and savings statements, one file with one account or several. Works from positioned text (extract.ts); pure.
//
// The layout: page 1 has a table of the accounts with their balances. Each account then has a block ("Account Number:"), a
// summary, and sections of date | description | amount, each closed by its "Total …" line. Amounts are printed without a
// sign: the section says which way the money went. Some accounts (savings) print one "Transaction Detail" table instead,
// with signed amounts and a running balance. Tiny hidden items "*start*…" and "*end*…" bracket the parts of a page;
// only what is inside a bracket is read, and the visible heading says which section it is (never the marker's own name).
import { dedupe } from "@/lib/statements/chase";
import { toLines, type Extracted, type TextItem } from "@/lib/statements/extract";
import { CHECKING_SECTIONS, UnknownFormat, type CheckingRow, type CheckingSection, type ChaseCheckingStatement } from "@/lib/statements/types";

const DATE_MAX_X = 60;
const AMOUNT_RIGHT = 533;
const PAGE_RIGHT = 590; // the barcode digits are printed past the edge
const WRAP_GAP = 13; // rows are at least 12.2 apart

const MONEY = /^-?\$?-?(\d{1,3}(,\d{3})*)?\.\d{2}$/;
const MARKER = /^\*(start|end)\*/i;
const cents = (s: string) => {
  const n = Number(s.replace(/[^\d]/g, ""));
  return s.includes("-") && n !== 0 ? -n : n;
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const LONG_DATE = `(${MONTHS.join("|")}) ?(\\d{1,2}), ?(\\d{4})`;
const PERIOD = new RegExp(`${LONG_DATE} through ${LONG_DATE}`);

const HEADINGS: [RegExp, CheckingSection | "detail" | "daily" | "summary" | "other-summary"][] = [
  [/^TRANSACTION DETAIL$/i, "detail"],
  [/^(CHECKING|SAVINGS) SUMMARY$/i, "summary"],
  [/^DEPOSITS AND ADDITIONS$/i, "deposits"],
  [/^CHECKS PAID$/i, "checks"],
  [/^ATM & DEBIT CARD WITHDRAWALS$/i, "card"],
  [/^ELECTRONIC WITHDRAWALS$/i, "electronic"],
  [/^OTHER WITHDRAWALS(, FEES & CHARGES)?$/i, "other"],
  [/^FEES$/i, "fees"],
  [/^DAILY ENDING BALANCE$/i, "daily"],
  [/^(ATM & DEBIT CARD|SERVICE CHARGE|OVERDRAFT.*) SUMMARY$/i, "other-summary"],
];
const SUMMARY_LINES: [RegExp, CheckingSection | "opening" | "closing"][] = [
  [/^Beginning Balance$/i, "opening"],
  [/^Deposits and Additions$/i, "deposits"],
  [/^Checks Paid$/i, "checks"],
  [/^ATM & Debit Card Withdrawals$/i, "card"],
  [/^Electronic Withdrawals$/i, "electronic"],
  [/^Other Withdrawals(, Fees & Charges)?$/i, "other"],
  [/^Fees$/i, "fees"],
  [/^Ending Balance$/i, "closing"],
];
const TOTALS: Record<CheckingSection, RegExp> = {
  deposits: /^Total Deposits and Additions\b/i,
  checks: /^Total Checks Paid\b/i,
  card: /^Total ATM & Debit Card Withdrawals\b/i,
  electronic: /^Total Electronic Withdrawals\b/i,
  other: /^Total Other Withdrawals\b/i,
  fees: /^Total Fees\b/i,
};
const CARD_PURCHASE = /^(?:Recurring )?Card Purchase\b[A-Za-z/ ]*?(\d{2})\/(\d{2})\b/i;

const ORDER: CheckingRow["section"][] = [...CHECKING_SECTIONS, "detail"];
const textOf = (line: readonly TextItem[]) => line.map((i) => i.str.trim()).join(" ").replace(/\s+/g, " ");

function isoDate(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d.toISOString().slice(0, 10) : null;
}

/** The text a person sees: markers, second copies and the barcode removed. */
function visible(doc: Extracted): TextItem[] {
  return dedupe(doc.items).filter((i) => !MARKER.test(i.str.trim()) && i.x < PAGE_RIGHT);
}

export function isChaseChecking(doc: Extracted): boolean {
  if (!doc.items.some((i) => MARKER.test(i.str.trim()))) return false;
  const lines = toLines(visible(doc)).map(textOf);
  const has = (re: RegExp) => lines.some((l) => re.test(l));
  return has(/JPMorgan Chase|chase\.com/i) && has(PERIOD) && has(/^(CHECKING|SAVINGS) SUMMARY\b/i);
}

type Block = { number: string; out: ChaseCheckingStatement; seen: Set<string>; done: boolean };

export function parseChaseChecking(doc: Extracted): ChaseCheckingStatement[] {
  if (!isChaseChecking(doc)) throw new UnknownFormat("Not a Chase checking statement this app can read.");
  const items = dedupe(doc.items).filter((i) => i.x < PAGE_RIGHT);
  const lines = toLines(items.filter((i) => !MARKER.test(i.str.trim())));

  const period = lines.map(textOf).map((t) => PERIOD.exec(t)).find((m) => m);
  const periodStart = period ? isoDate(Number(period[3]), MONTHS.indexOf(period[1]) + 1, Number(period[2])) : null;
  const periodEnd = period ? isoDate(Number(period[6]), MONTHS.indexOf(period[4]) + 1, Number(period[5])) : null;
  if (!periodStart || !periodEnd) throw new UnknownFormat("The statement period is missing from the first page.");

  // ---- the brackets: a "*start*" opens one and an "*end*" closes one, top to bottom. The names after them do not always
  // agree, so they are paired by order alone. A line's bracket is the nearest start above it that is still open.
  const markers = items.filter((i) => MARKER.test(i.str.trim())).sort((a, b) => a.page - b.page || b.y - a.y);
  const bracketOf = (line: readonly TextItem[]): number | null => {
    const open: number[] = [];
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      if (m.page !== line[0].page) continue;
      const starts = /^\*start\*/i.test(m.str.trim());
      if (starts ? m.y < line[0].y - 1 : m.y <= line[0].y + 1) break;
      if (starts) open.push(i);
      else open.pop();
    }
    return open.at(-1) ?? null;
  };

  // ---- page 1: the table of accounts, where there is one
  const table = new Map<string, { name: string; openingCents: number; closingCents: number }>();
  let tableTotal: { openingCents: number; closingCents: number } | null = null;
  for (const line of lines.filter((l) => l[0].page === 1)) {
    const money = line.filter((i) => MONEY.test(i.str.trim()));
    if (money.length !== 2) continue;
    const balances = { openingCents: cents(money[0].str), closingCents: cents(money[1].str) };
    const at = line.findIndex((i) => /^\d{8,}$/.test(i.str.trim()));
    if (at > 0) table.set(line[at].str.trim(), { name: textOf(line.slice(0, at)), ...balances });
    else if (!tableTotal && table.size && /^Total$/i.test(line[0].str.trim())) tableTotal = balances;
  }

  const blocks = new Map<string, Block>();
  const blockFor = (number: string) => {
    let b = blocks.get(number);
    if (!b) {
      const out: ChaseCheckingStatement = {
        format: "chase-checking", periodStart, periodEnd, last4: number.slice(-4), accountName: table.get(number)?.name ?? "", headersMatch: true,
        openingCents: 0, closingCents: 0, summary: { deposits: 0, checks: 0, card: 0, electronic: 0, other: 0, fees: 0 },
        sectionTotals: {}, dailyBalances: [], rows: [], problems: [],
      };
      blocks.set(number, (b = { number, out, seen: new Set(), done: false }));
    }
    return b;
  };

  // the account the page headers name ("Primary Account:", or "Account Number:" when there is only one)
  let primary: string | null = null;
  let headersMatch = true;
  let current: Block | null = null;
  let section: CheckingSection | "detail" | "daily" | "summary" | null = null;
  let columns = false;
  let bracket: number | null = null;
  let wrapTo: { row: CheckingRow; page: number; y: number } | null = null;

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const text = textOf(line);
    const { page, x, y } = line[0];
    const number = /(Primary Account|Account Number):? ?(\d{8,})\b/i.exec(text);

    const here = bracketOf(line);
    if (here === null) {
      if (number && /Primary|Account Number/i.test(number[1])) {
        primary ??= number[2];
        if (primary !== number[2]) headersMatch = false;
      }
      continue;
    }
    // a section ends with its bracket, unless the next one carries straight on with the column header
    if (here !== bracket) {
      bracket = here;
      if (!/^DATE DESCRIPTION AMOUNT( BALANCE)?$/i.test(text)) section = null;
      wrapTo = null;
    }
    if (number) {
      current = blockFor(number[2]);
      section = null;
      wrapTo = null;
      continue;
    }

    // printed on a line of its own above a heading that runs onto another page
    if (/^\(continued\)$/i.test(text)) continue;

    const title = text.replace(/\s*\(?\s*continued\s*\)?$/i, "");
    const heading = HEADINGS.find(([re]) => re.test(title));
    if (heading) {
      // a statement of one account may have no block line of its own
      if (!current && primary && heading[1] !== "other-summary") current = blockFor(primary);
      section = heading[1] === "other-summary" ? null : heading[1];
      columns = false;
      wrapTo = null;
      continue;
    }
    if (!section || !current) continue;
    const { out } = current;
    const unread = () => out.problems.push(`page ${page}, y ${Math.round(y)}: a line in ${section} was not understood`);
    const last = line.at(-1)!;
    const amount = MONEY.test(last.str.trim()) ? cents(last.str) : null;

    if (section === "summary") {
      if (/^(INSTANCES )?AMOUNT$/i.test(text) || current.done) continue;
      const label = textOf(line.slice(0, -1)).replace(/ \d+$/, "");
      const found = amount === null ? undefined : SUMMARY_LINES.find(([re]) => re.test(label));
      if (!found) {
        unread();
        continue;
      }
      current.seen.add(found[1]);
      if (found[1] === "opening") out.openingCents = amount!;
      else if (found[1] === "closing") {
        out.closingCents = amount!;
        current.done = true; // interest and yield lines follow
      } else out.summary[found[1]] = amount!;
      continue;
    }

    if (section === "daily") {
      for (let i = 0; i + 1 < line.length; i++) {
        const m = /^(\d{2})\/(\d{2})$/.exec(line[i].str.trim());
        if (!m || !MONEY.test(line[i + 1].str.trim())) continue;
        const date = dayInPeriod(Number(m[1]), Number(m[2]), periodStart, periodEnd);
        if (date) out.dailyBalances.push({ date, balanceCents: cents(line[i + 1].str) });
      }
      continue;
    }

    if (section === "detail") {
      if (/^DATE DESCRIPTION AMOUNT BALANCE$/i.test(text)) {
        columns = true;
        wrapTo = null;
        continue;
      }
      const when = x <= DATE_MAX_X ? /^(\d{2})\/(\d{2})$/.exec(line[0].str.trim()) : null;
      const moved = line.at(-2);
      const date = when ? dayInPeriod(Number(when[1]), Number(when[2]), periodStart, periodEnd) : null;
      if (columns && date && amount !== null && line.length > 3 && moved && MONEY.test(moved.str.trim())) {
        const row: CheckingRow = { section: "detail", page, date, description: textOf(line.slice(1, -2)), amountCents: -cents(moved.str) || 0, balanceCents: amount };
        out.rows.push(row);
        wrapTo = { row, page, y };
      } else if (columns && /^(Beginning|Ending) Balance\b/i.test(text) && amount !== null) {
        // the table's own first and last lines: they say what the summary says
        if (amount !== (/^Beginning/i.test(text) ? out.openingCents : out.closingCents)) unread();
        wrapTo = null;
      } else if (columns && wrapTo && wrapTo.page === page && wrapTo.y - y <= WRAP_GAP && !when && x > DATE_MAX_X && amount === null) {
        wrapTo.row.description = `${wrapTo.row.description} ${text}`;
        wrapTo.y = y;
      } else unread();
      continue;
    }

    const kind: CheckingSection = section;
    if (/\bAMOUNT$/.test(text) && /\bDATE\b|CHECK/.test(text)) {
      columns = true;
      wrapTo = null;
      continue;
    }
    // a two-line column header on the checks table, and its footnotes
    if (kind === "checks" && (/^(CHECK )?(NUMBER|NO\.?)\b/i.test(text) || /^[*^]/.test(text) || /image of this check|gap in check sequence/i.test(text))) continue;

    if (TOTALS[kind].test(text)) {
      if (amount === null) unread();
      else out.sectionTotals[kind] = amount;
      section = null;
      wrapTo = null;
      continue;
    }
    if (!columns) {
      unread();
      continue;
    }

    const hasAmount = amount !== null && Math.abs(last.x + last.width - AMOUNT_RIGHT) <= 8;
    const sign = kind === "deposits" ? -1 : 1;
    let row: CheckingRow | null = null;
    if (kind === "checks") {
      const m = /^(\d+)(?: ?[*^])*(?: .*?)??(?: (\d{2})\/(\d{2}))+ \$?[\d,]*\.\d{2}$/.exec(text);
      const date = m ? dayInPeriod(Number(m[2]), Number(m[3]), periodStart, periodEnd) : null;
      if (m && date && hasAmount) row = { section: kind, page, date, description: `Check ${m[1]}`, amountCents: sign * amount!, checkNumber: m[1] };
    } else {
      const when = x <= DATE_MAX_X ? /^(\d{2})\/(\d{2})$/.exec(line[0].str.trim()) : null;
      if (when && hasAmount && line.length > 2) {
        const date = dayInPeriod(Number(when[1]), Number(when[2]), periodStart, periodEnd);
        if (date) {
          const description = textOf(line.slice(1, -1));
          row = { section: kind, page, date, description, amountCents: sign * amount! };
        } else {
          out.problems.push(`page ${page}, y ${Math.round(y)}: a row dated outside the statement period`);
          continue;
        }
      }
    }
    if (row) {
      out.rows.push(row);
      wrapTo = { row, page, y };
      continue;
    }
    // below a row, without a date or an amount: more of its description
    if (wrapTo && wrapTo.page === page && wrapTo.y - y <= WRAP_GAP && !hasAmount && x > DATE_MAX_X) {
      wrapTo.row.description = `${wrapTo.row.description} ${text}`;
      wrapTo.y = y;
    } else unread();
  }

  // an account in the table with no block of its own is still an account of this file, and it does not add up
  for (const number of table.keys()) blockFor(number);
  if (!blocks.size) throw new UnknownFormat("No account was found in this statement.");

  const sum = (pick: "openingCents" | "closingCents") => [...table.values()].reduce((n, a) => n + a[pick], 0);
  return [...blocks.values()].map(({ number, out, seen }) => {
    if (!seen.has("opening") || !seen.has("closing")) out.problems.push("the account summary is missing or incomplete");
    for (const row of out.rows) {
      const m = CARD_PURCHASE.exec(row.description);
      if (!m) continue;
      // bought on or before the day it posted
      const year = Number(row.date.slice(0, 4)) - (`${m[1]}-${m[2]}` > row.date.slice(5) ? 1 : 0);
      const txnDate = isoDate(year, Number(m[1]), Number(m[2]));
      if (txnDate) row.txnDate = txnDate;
    }
    const listed = table.get(number);
    if (listed) out.table = { openingCents: listed.openingCents, closingCents: listed.closingCents };
    else if (table.size) out.problems.push("the account is not in the table on the first page");
    if (tableTotal) out.tableTotal = { openingOffCents: sum("openingCents") - tableTotal.openingCents, closingOffCents: sum("closingCents") - tableTotal.closingCents };
    out.headersMatch = headersMatch;
    out.rows.sort((a, b) => ORDER.indexOf(a.section) - ORDER.indexOf(b.section) || a.page - b.page);
    return out;
  });
}

/** A month and day printed on this statement: the one that falls in its period (which may cross a new year). */
function dayInPeriod(month: number, day: number, from: string, to: string): string | null {
  for (const year of new Set([Number(from.slice(0, 4)), Number(to.slice(0, 4))])) {
    const date = isoDate(year, month, day);
    if (date && date >= from && date <= to) return date;
  }
  return null;
}
