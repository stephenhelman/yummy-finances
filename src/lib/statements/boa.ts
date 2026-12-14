// Bank of America checking statements (Business Advantage layout). Works from positioned text (extract.ts); pure.
//
// The layout: page 1 has the summary; each section has a title, a "Date … Amount" header and rows of date | description |
// amount. A description may wrap onto lines below. Checks are two to a line. Anything inside an open section that is none of
// these is reported as a problem, so nothing is dropped without saying so. Everything outside a section is ignored (notices,
// check images, blank pages).
import { toLines, type Extracted, type TextItem } from "@/lib/statements/extract";
import { UnknownFormat, type BoaStatement, type Section, type StatementRow } from "@/lib/statements/types";

// Where the columns are, in points
const DATE_X = 36;
const DESCRIPTION_X = 90.8;
const AMOUNT_RIGHT = 576;
const CHECKS_SPLIT_X = 330; // left check | right check
const SUMMARY_RIGHT = 345;
const near = (value: number, column: number, slack = 4) => Math.abs(value - column) <= slack;
const WRAP_GAP = 13; // a wrapped line sits 10.8 below; the next row at least 14.4

const MONEY = /^-?\$?-?\d{1,3}(,\d{3})*\.\d{2}$/;
const cents = (s: string) => {
  const n = Number(s.replace(/[^\d]/g, ""));
  return s.includes("-") && n !== 0 ? -n : n;
};
const flip = (n: number) => (n === 0 ? 0 : -n);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const LONG_DATE = `(${MONTHS.join("|")}) (\\d{1,2}), (\\d{4})`;
const PERIOD = new RegExp(`for ${LONG_DATE} to ${LONG_DATE}`);

function isoDate(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d.toISOString().slice(0, 10) : null;
}
const rowDate = (s: string) => {
  const m = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(s);
  return m ? isoDate(2000 + Number(m[3]), Number(m[1]), Number(m[2])) : null;
};

const textOf = (line: readonly TextItem[]) => line.map((i) => i.str.trim()).join(" ").replace(/\s+/g, " ");
const isAmount = (i: TextItem | undefined, right: number) => !!i && MONEY.test(i.str.trim()) && near(i.x + i.width, right, 6);

const TITLES: [RegExp, Section | "ledger"][] = [
  [/^Deposits and other credits( - continued)?$/, "deposits"],
  [/^Withdrawals and other debits( - continued)?$/, "withdrawals"],
  [/^Checks( - continued)?$/, "checks"],
  [/^Service fees( - continued)?$/, "fees"],
  [/^Daily ledger balances( - continued)?$/, "ledger"],
];
const TOTALS: Record<Section, RegExp> = {
  deposits: /^Total deposits and other credits\b/,
  withdrawals: /^Total withdrawals and other debits\b/,
  checks: /^Total checks\b/,
  fees: /^Total service fees\b/,
};

export function isBoaChecking(doc: Extracted): boolean {
  const first = toLines(doc.items.filter((i) => i.page === 1)).map(textOf);
  const has = (re: RegExp) => first.some((l) => re.test(l));
  return has(/Bank of America/) && has(/^Account summary\b/) && has(/^Beginning balance on /) && has(/^Deposits and other credits /) && has(/^Withdrawals and other debits /);
}

export function parseBoaChecking(doc: Extracted): BoaStatement {
  if (!isBoaChecking(doc)) throw new UnknownFormat("Not a Bank of America checking statement this app can read.");
  const lines = toLines(doc.items);

  // ---- page 1: period, account, summary (the right-hand column of counts shares no baseline with the amounts)
  const first = lines.filter((l) => l[0].page === 1);
  const period = first.map(textOf).map((t) => PERIOD.exec(t)).find((m) => m);
  const account = first.map(textOf).map((t) => /Account number:\s*([\d ]+\d)/.exec(t)).find((m) => m);
  const periodStart = period ? isoDate(Number(period[3]), MONTHS.indexOf(period[1]) + 1, Number(period[2])) : null;
  const periodEnd = period ? isoDate(Number(period[6]), MONTHS.indexOf(period[4]) + 1, Number(period[5])) : null;
  if (!periodStart || !periodEnd || !account) throw new UnknownFormat("The statement period or account number is missing from the first page.");
  const last4 = account[1].replace(/ /g, "").slice(-4);

  const figure = (label: RegExp): number | null => {
    for (const line of first) {
      // the words left of the value column, however the PDF split them
      if (!near(line[0].x, DATE_X) || !label.test(textOf(line.filter((i) => i.x < SUMMARY_RIGHT && !isAmount(i, SUMMARY_RIGHT))))) continue;
      const amount = line.find((i) => isAmount(i, SUMMARY_RIGHT));
      if (amount) return cents(amount.str);
    }
    return null;
  };
  const printedCount = (label: RegExp) => first.map(textOf).map((t) => label.exec(t)).find((m) => m)?.[1];
  const openingCents = figure(/^Beginning balance on /);
  const closingCents = figure(/^Ending balance on /);
  const deposits = figure(/^Deposits and other credits$/);
  const withdrawals = figure(/^Withdrawals and other debits$/);
  if (openingCents === null || closingCents === null || deposits === null || withdrawals === null) throw new UnknownFormat("The account summary is incomplete.");

  const out: BoaStatement = {
    format: "boa-checking", periodStart, periodEnd, last4, headersMatch: true, openingCents, closingCents,
    // a statement with no checks or fees at all may leave the line out; the balances then still have to tie out
    summary: { deposits, withdrawals, checks: figure(/^Checks$/) ?? 0, fees: figure(/^Service fees$/) ?? 0 },
    sectionTotals: {}, printedCounts: {}, cardSubtotals: [], dailyBalances: [], rows: [], problems: [],
  };
  const depositCount = printedCount(/# of deposits\/credits:\s*(\d+)/);
  const withdrawalCount = printedCount(/# of withdrawals\/debits:\s*(\d+)/);
  if (depositCount) out.printedCounts.deposits = Number(depositCount);
  if (withdrawalCount) out.printedDebitCount = Number(withdrawalCount);

  // ---- the sections
  let section: Section | "ledger" | null = null;
  let table = false; // past the section's column header: the service fee section has paragraphs and a summary table first
  let totalled = false; // checks: the count of checks follows the total
  let wrapTo: { row: StatementRow; page: number; y: number } | null = null;
  let card: { rowsCents: number } | null = null;
  const unread = (line: readonly TextItem[]) => out.problems.push(`page ${line[0].page}, y ${Math.round(line[0].y)}: a line in ${section} was not understood`);

  const add = (row: StatementRow) => {
    if (row.date < out.periodStart || row.date > out.periodEnd) out.problems.push(`page ${row.page}: a row dated outside the statement period`);
    out.rows.push(row);
    if (card) card.rowsCents += flip(row.amountCents);
  };

  for (const line of lines) {
    const text = textOf(line);
    const { page, x, y } = line[0];

    // every page's header and footer
    const header = /Account # ?([\d ]+\d)/.exec(text);
    if (header && page > 1) {
      if (header[1].replace(/ /g, "").slice(-4) !== last4) out.headersMatch = false;
      continue;
    }
    // below "continued" some statements print an advertisement: the section starts again under its title on the next page
    // (a tracking code in the margin can share its line)
    if (/continued on the next page$/.test(text)) {
      section = null;
      wrapTo = null;
      continue;
    }
    if (/Page \d+ of \d+$/.test(text) || /^Your (checking|savings) account$/.test(text)) continue;

    const title = near(x, DATE_X) ? TITLES.find(([re]) => re.test(text)) : undefined;
    if (title) {
      section = title[1];
      table = false;
      totalled = false;
      wrapTo = null;
      continue;
    }
    if (!section) continue;

    if (section === "ledger") {
      if (/^Date\b/.test(text)) continue;
      const pairs: { date: string; balanceCents: number }[] = [];
      for (let i = 0; i + 1 < line.length; i += 2) {
        const m = /^(\d{2})\/(\d{2})$/.exec(line[i].str.trim());
        const year = Number((m && `${m[1]}-${m[2]}` < periodStart.slice(5) ? periodEnd : periodStart).slice(0, 4));
        const date = m ? isoDate(year, Number(m[1]), Number(m[2])) : null;
        if (date && MONEY.test(line[i + 1].str.trim())) pairs.push({ date, balanceCents: cents(line[i + 1].str) });
      }
      if (pairs.length && pairs.length * 2 === line.length) out.dailyBalances.push(...pairs);
      else section = null; // the table has ended
      continue;
    }

    const current: Section = section;
    if (/^Date\b/.test(text) && /Amount$/.test(text)) {
      table = true;
      wrapTo = null;
      continue;
    }

    if (TOTALS[current].test(text)) {
      // one check to a line prints a single column, so its total is not at the right-hand edge
      const amount = line.find((i) => isAmount(i, AMOUNT_RIGHT)) ?? (current === "checks" ? line.findLast((i) => MONEY.test(i.str.trim())) : undefined);
      if (amount) out.sectionTotals[current] = cents(amount.str);
      else unread(line);
      wrapTo = null;
      card = null;
      if (current === "checks") totalled = true;
      else section = null;
      continue;
    }

    if (current === "checks") {
      const count = /^Total # of checks:? (\d+)$/.exec(text);
      if (count) {
        out.printedCounts.checks = Number(count[1]);
        section = null;
      } else if (!totalled && table) {
        for (const half of [line.filter((i) => i.x < CHECKS_SPLIT_X), line.filter((i) => i.x >= CHECKS_SPLIT_X)]) {
          if (!half.length) continue;
          const [when, number, amount] = half.map((i) => i.str.trim());
          const date = rowDate(when);
          const check = /^(\d+)\*?$/.exec(number ?? ""); // "*": a gap in the check numbers before this one
          if (half.length === 3 && date && check && MONEY.test(amount)) add({ section: "checks", page, date, description: `Check ${check[1]}`, amountCents: flip(cents(amount)), checkNumber: check[1] });
          else unread(half);
        }
      }
      // after the total: the footnote about gaps
      continue;
    }

    if (!table) {
      if (current !== "fees") unread(line);
      continue;
    }

    if (/^Card account #/.test(text)) {
      card = { rowsCents: 0 };
      wrapTo = null;
      continue;
    }
    if (/^Subtotal for card account #/.test(text)) {
      const amount = line.find((i) => isAmount(i, AMOUNT_RIGHT));
      if (amount && card) out.cardSubtotals.push({ page, printedCents: cents(amount.str), rowsCents: card.rowsCents });
      else unread(line);
      card = null;
      wrapTo = null;
      continue;
    }

    const date = near(x, DATE_X) ? rowDate(line[0].str.trim()) : null;
    const amount = line.at(-1);
    if (date && line.length > 1 && isAmount(amount, AMOUNT_RIGHT)) {
      const row: StatementRow = { section: current, page, date, description: textOf(line.slice(1, -1)), amountCents: flip(cents(amount!.str)) };
      add(row);
      wrapTo = { row, page, y };
    } else if (wrapTo && wrapTo.page === page && wrapTo.y - y <= WRAP_GAP && near(x, DESCRIPTION_X) && !isAmount(amount, AMOUNT_RIGHT)) {
      wrapTo.row.description = `${wrapTo.row.description} ${text}`.trim();
      wrapTo.y = y;
    } else unread(line);
  }
  return out;
}
