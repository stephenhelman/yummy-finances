// Chase credit card statements. Works from positioned text (extract.ts); pure.
//
// The layout: page 1 has the account summary on the left, beside promotional text. The pages with an "Account Activity"
// column header have the rows: date (month and day only) | description | amount, with payments and credits negative. After
// each cardholder's rows come their name and "TRANSACTIONS THIS CYCLE (CARD nnnn) $n" (a trailing "-" is a net credit).
// Bold text is drawn twice, so copies are dropped first. Anything inside the table that is none of these is reported as a
// problem. Everything outside it is ignored (legal text, year-to-date totals, the APR table, footers).
import { toLines, type Extracted, type TextItem } from "@/lib/statements/extract";
import { UnknownFormat, type CardRow, type CardType, type ChaseStatement } from "@/lib/statements/types";

// Where the columns are, in points
const SUMMARY_X = 18;
const SUMMARY_END_X = 260; // the promotional column starts after this
const DATE_X = 26.6;
const DESCRIPTION_FROM = 104; // with its "&" at 107, without at 112
const DESCRIPTION_TO = 115;
const AMOUNT_RIGHT = 486;
const near = (value: number, column: number, slack = 4) => Math.abs(value - column) <= slack;
const WRAP_GAP = 14; // rows are 12.9 apart
const FOREIGN_TO = 135; // a foreign purchase's currency and rate lines are indented further than a wrapped description
// An airline ticket's details under its purchase: the travel date, then a line per flight. Not part of the merchant's name.
const FLIGHT_LEG = /^(\d{6} )?\d{1,2} [A-Z0-9]{1,2} [A-Z]{3} [A-Z]{3}$/;
const FLIGHT_FROM = 80;
const FLIGHT_GAP = 15;

const AMOUNT = /^-?(\d{1,3}(,\d{3})*)?\.\d{2}$/;
const SUMMARY_MONEY = /^[+-]?\$\d{1,3}(,\d{3})*\.\d{2}$/;
const cents = (s: string) => {
  const n = Number(s.replace(/[^\d]/g, ""));
  return s.includes("-") && n !== 0 ? -n : n;
};

const SUMMARY_LINES: [CardType | "opening" | "closing", RegExp][] = [
  ["opening", /^Previous Balance\b/],
  ["credits", /^Payment, Credits\b/],
  ["purchases", /^Purchases\b/],
  ["cashAdvances", /^Cash Advances\b/],
  ["balanceTransfers", /^Balance Transfers\b/],
  ["fees", /^Fees Charged\b/],
  ["interest", /^Interest Charged\b/],
  ["closing", /^New Balance\b/],
];

// sub-headings some statements put inside the table
const HEADINGS: [RegExp, CardType][] = [
  [/^PAYMENTS AND OTHER CREDITS$/i, "credits"],
  [/^PURCHASES?$/i, "purchases"],
  [/^CASH ADVANCES$/i, "cashAdvances"],
  [/^BALANCE TRANSFERS$/i, "balanceTransfers"],
  [/^FEES CHARGED$/i, "fees"],
  [/^INTEREST CHARGED$/i, "interest"],
];
const FEE = /^(LATE|ANNUAL MEMBERSHIP|FOREIGN TRANSACTION|CASH ADVANCE|BALANCE TRANSFER|RETURNED PAYMENT|RETURNED CHECK|OVERLIMIT|MY CHASE PLAN)\s+FEE\b/i;

// Without a sub-heading the description says which summary line a charge belongs to. A wrong guess fails the tie-out.
function typeOf(description: string, amountCents: number, heading: CardType | null): CardType {
  if (amountCents < 0) return "credits";
  if (/\bINTEREST CHARGE/i.test(description)) return "interest";
  if (FEE.test(description)) return "fees";
  if (heading && heading !== "credits") return heading;
  if (/^CASH ADVANCE\b/i.test(description)) return "cashAdvances";
  if (/^BALANCE TRANSFER\b/i.test(description)) return "balanceTransfers";
  return "purchases";
}

/** Drops the second copy of text drawn twice for a bold look: same words, same box within half a point. */
export function dedupe(items: readonly TextItem[]): TextItem[] {
  const seen = new Map<string, TextItem[]>();
  return items.filter((item) => {
    const key = `${item.page} ${item.str}`;
    const same = seen.get(key) ?? [];
    if (same.some((o) => near(o.x, item.x, 0.5) && near(o.y, item.y, 0.5) && near(o.width, item.width, 0.5))) return false;
    seen.set(key, [...same, item]);
    return true;
  });
}

const textOf = (line: readonly TextItem[]) => line.map((i) => i.str.trim()).join(" ").replace(/\s+/g, " ");

function isoDate(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d.toISOString().slice(0, 10) : null;
}

/** A month and day on a statement that closed on `closing`: the latest such date that is not after it. */
function rowDate(monthDay: string, closing: string): string | null {
  const m = /^(\d{2})\/(\d{2})$/.exec(monthDay);
  if (!m) return null;
  const year = Number(closing.slice(0, 4)) - (`${m[1]}-${m[2]}` > closing.slice(5) ? 1 : 0);
  return isoDate(year, Number(m[1]), Number(m[2]));
}

const summaryLines = (items: readonly TextItem[]) => toLines(items.filter((i) => i.page === 1 && i.x < SUMMARY_END_X));

export function isChaseCard(doc: Extracted): boolean {
  const first = summaryLines(dedupe(doc.items)).map(textOf);
  return [/^Previous Balance\b/, /^Payment, Credits\b/, /^New Balance\b/, /^Opening\/Closing Date\b/].every((re) => first.some((l) => re.test(l)));
}

export function parseChaseCard(doc: Extracted): ChaseStatement {
  if (!isChaseCard(doc)) throw new UnknownFormat("Not a Chase credit card statement this app can read.");
  const items = dedupe(doc.items);

  // ---- page 1: period, account, summary. The payment coupon repeats some of it further right; it is not read.
  const first = summaryLines(items).filter((l) => near(l[0].x, SUMMARY_X));
  const match = (re: RegExp) => first.map(textOf).map((t) => re.exec(t)).find((m) => m);
  const shortDate = (s: string) => {
    const m = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(s);
    return m ? isoDate(2000 + Number(m[3]), Number(m[1]), Number(m[2])) : null;
  };
  const period = match(/^Opening\/Closing Date (\S+) - (\S+)/);
  const account = match(/^Account Number: ([X\d ]*\d{4})$/i);
  const periodStart = period ? shortDate(period[1]) : null;
  const periodEnd = period ? shortDate(period[2]) : null;
  if (!periodStart || !periodEnd || !account) throw new UnknownFormat("The statement period or account number is missing from the first page.");

  const figures = new Map<string, number>();
  for (const [name, label] of SUMMARY_LINES) {
    for (const line of first) {
      const amount = line.find((i) => SUMMARY_MONEY.test(i.str.trim()));
      if (amount && label.test(textOf(line))) {
        figures.set(name, cents(amount.str));
        break;
      }
    }
    if (!figures.has(name)) throw new UnknownFormat("The account summary is incomplete.");
  }
  const figure = (name: string) => figures.get(name)!;

  const out: ChaseStatement = {
    format: "chase-card", periodStart, periodEnd, last4: account[1].slice(-4), headersMatch: true,
    openingCents: figure("opening"), closingCents: figure("closing"),
    summary: {
      credits: figure("credits"), purchases: figure("purchases"), cashAdvances: figure("cashAdvances"),
      balanceTransfers: figure("balanceTransfers"), fees: figure("fees"), interest: figure("interest"),
    },
    cardTotals: [], rows: [], problems: [],
  };
  // a transaction can post a while after it happens, but not a season after
  const earliest = new Date(Date.parse(`${periodStart}T00:00:00Z`) - 90 * 86_400_000).toISOString().slice(0, 10);

  // ---- the activity. The table opens at the column header on each page; the card block carries across pages.
  const lines = toLines(items);
  let table = false;
  let page = 0;
  let heading: CardType | null = null;
  let wrapTo: { row: CardRow; y: number } | null = null;
  let blockCents = 0;

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const text = textOf(line);
    const { x, y } = line[0];
    if (line[0].page !== page) {
      page = line[0].page;
      table = false;
      wrapTo = null;
    }
    if (/Merchant Name or Transaction Description/i.test(text)) {
      table = true;
      wrapTo = null;
      continue;
    }
    if (!table) continue;
    if (/\bTotals Year-to-Date\b/i.test(text) || /^INTEREST CHARGES\b/i.test(text)) {
      table = false;
      continue;
    }
    if (/\bPage \d+ of \d+\b/.test(text) || /Statement Date:/.test(text)) {
      table = false; // the footer: nothing below it is a row
      continue;
    }

    const total = /TRANSACTIONS THIS CYCLE \(CARD (\d{4})\) \$([\d,]*\.\d{2})(-?)/i.exec(text);
    if (total) {
      out.cardTotals.push({ page, cardLast4: total[1], printedCents: cents(total[3] + total[2]), rowsCents: blockCents });
      blockCents = 0;
      heading = null;
      wrapTo = null;
      continue;
    }
    if (/^INCLUDING PAYMENTS RECEIVED$/i.test(text) || /^TOTAL (FEES|INTEREST) FOR THIS PERIOD\b/i.test(text)) {
      wrapTo = null;
      continue;
    }
    // the cardholder's name, on the line above their total
    if (/TRANSACTIONS THIS CYCLE/i.test(textOf(lines[n + 1] ?? []))) {
      wrapTo = null;
      continue;
    }
    const found = HEADINGS.find(([re]) => re.test(text));
    if (found) {
      heading = found[1];
      wrapTo = null;
      continue;
    }

    const date = near(x, DATE_X) ? rowDate(line[0].str.trim(), periodEnd) : null;
    const amount = line.at(-1)!;
    const hasAmount = AMOUNT.test(amount.str.trim()) && near(amount.x + amount.width, AMOUNT_RIGHT, 6);
    if (date && line.length > 2 && hasAmount) {
      const printed = textOf(line.slice(1, -1));
      const marked = printed.startsWith("&");
      const description = marked ? printed.slice(1).trim() : printed;
      const amountCents = cents(amount.str);
      const row: CardRow = { section: typeOf(description, amountCents, heading), page, date, description, amountCents, marked };
      if (date < earliest) out.problems.push(`page ${page}: a row dated long before the statement period`);
      out.rows.push(row);
      blockCents += amountCents;
      wrapTo = { row, y };
      continue;
    }

    if (wrapTo && !hasAmount && wrapTo.y - y <= FLIGHT_GAP && x >= FLIGHT_FROM && x <= FOREIGN_TO && FLIGHT_LEG.test(text)) {
      wrapTo.y = y;
      continue;
    }

    // below a row, without an amount: more of its description, or a foreign purchase's "date currency" and rate lines
    const rest = date ? line.slice(1) : line;
    // the currency line starts with the date again, either in the date column or indented; the rate line follows it
    const exchange = /EXCHG RATE/i.test(textOf(lines[n + 1] ?? []));
    const foreign = !!date && exchange;
    const indented = /EXCHG RATE/i.test(text) || (exchange && /^\d{2}\/\d{2}\b/.test(text));
    const to = indented ? FOREIGN_TO : DESCRIPTION_TO;
    if (wrapTo && wrapTo.y - y <= WRAP_GAP && !hasAmount && (!date || foreign) && rest.length && rest[0].x >= DESCRIPTION_FROM && rest[0].x <= to) {
      // an indented currency line repeats the date: the row already has it
      const more = indented ? textOf(line).replace(/^\d{2}\/\d{2} /, "") : textOf(line);
      wrapTo.row.description = `${wrapTo.row.description} ${more}`;
      wrapTo.y = y;
    } else out.problems.push(`page ${page}, y ${Math.round(y)}: a line in the account activity was not understood`);
  }
  return out;
}
