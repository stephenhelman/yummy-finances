// Invented Chase checking and savings statements, laid out like the real ones: every name, number and amount is made up.
// The "*start*" and "*end*" items are the hidden markers, with end names that do not match their start, as in the real
// files. buildChaseChecking() returns PDF bytes, so tests go through the same extraction as a real file.
import { toPdf } from "./boa";

type Text = { x: number; y: number; text: string };
type Page = Text[];

export type Row = { date: string; text: string; cents: number; more?: string[] }; // cents as printed: unsigned in a section, signed in detail
export type Account = {
  name: string;
  number: string;
  openingCents: number;
  sections: Partial<Record<"deposits" | "checks" | "card" | "electronic" | "fees", Row[]>>;
  /** A "Transaction Detail" table instead of sections. */
  detail?: Row[];
};
export type CheckingFixture = { period: [string, string]; accounts: Account[] };

const SIZE = 7;
const CHAR = SIZE * 0.6; // Courier: every glyph is the same width
const at = (x: number, y: number, text: string): Text => ({ x, y, text });
const ending = (right: number, y: number, text: string): Text => at(right - text.length * CHAR, y, text);
const plain = (cents: number) => `${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100).toLocaleString("en-US")}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
const dollars = (cents: number) => plain(cents).replace(/^(-?)/, "$1$$");
const sum = (xs: readonly { cents: number }[] = []) => xs.reduce((n, x) => n + x.cents, 0);

const TITLES = { deposits: "DEPOSITS AND ADDITIONS", checks: "CHECKS PAID", card: "ATM & DEBIT CARD WITHDRAWALS", electronic: "ELECTRONIC WITHDRAWALS", fees: "FEES" } as const;
const LABELS = { deposits: "Deposits and Additions", checks: "Checks Paid", card: "ATM & Debit Card Withdrawals", electronic: "Electronic Withdrawals", fees: "Fees" } as const;
const KINDS = ["deposits", "checks", "card", "electronic", "fees"] as const;

/** The signed summary figures, as printed. */
export function summaryOf(a: Account) {
  const detail = a.detail ?? [];
  const summary = a.detail
    ? { deposits: sum(detail.filter((r) => r.cents > 0)), checks: 0, card: 0, electronic: sum(detail.filter((r) => r.cents < 0)), fees: 0 }
    : { deposits: sum(a.sections.deposits), checks: -sum(a.sections.checks), card: -sum(a.sections.card), electronic: -sum(a.sections.electronic), fees: -sum(a.sections.fees) };
  return { summary, closingCents: a.openingCents + Object.values(summary).reduce((n, x) => n + x, 0) };
}

/** `perPage` keeps pages short so that sections run over, as they do on a long statement. */
export function checkingPages(f: CheckingFixture, perPage = 3): Page[] {
  const [from, to] = f.period;
  const primary = f.accounts[0].number;
  const pages: Page[] = [];
  let page: Page = [];
  let y = 0;
  let marks = 0;

  const header = (): Page => [at(358, 760, `${from} through ${to}`), at(369, 748, "Primary Account:"), at(440, 748, primary)];
  const flush = () => {
    if (page.length) pages.push([...page, at(463, 23, `Page ${pages.length + 2} of 9`), at(605.7, y - 4, "00000000000000000000")]);
    page = [];
  };
  const newPage = () => {
    flush();
    page = header();
    y = 720;
  };
  const room = (need: number) => {
    if (y - need < 40) newPage();
  };
  const bracket = (name: string, body: () => void) => {
    page.push(at(30, y, `*start*${name}`));
    y -= 18;
    body();
    y -= 4;
    page.push(at(30, y, `*end*other_name_${++marks}`));
    y -= 6;
  };
  const line = (...texts: Text[]) => {
    page.push(...texts);
    y -= 12.3;
  };

  const first: Page = [...header(), at(59, 731, "JPMorgan Chase Bank, N.A."), at(30, 400, "*start*consolidated_balance"), at(40, 316, "CHECKING & SAVINGS"), at(40, 298, "ACCOUNT"), at(400, 298, "BEGINNING BALANCE"), at(491, 298, "ENDING BALANCE")];
  let ty = 279;
  let opening = 0;
  let closing = 0;
  for (const a of f.accounts) {
    const c = summaryOf(a).closingCents;
    first.push(at(40, ty, a.name), at(237.6, ty, a.number), ending(476, ty, dollars(a.openingCents)), ending(554, ty, dollars(c)));
    opening += a.openingCents;
    closing += c;
    ty -= 13;
  }
  first.push(at(40, ty, "Total"), ending(476, ty, dollars(opening)), ending(554, ty, dollars(closing)));
  first.push(at(40, ty - 30, "TOTAL ASSETS"), ending(476, ty - 30, dollars(opening)), ending(554, ty - 30, dollars(closing)), at(30, ty - 45, "*end*something_else"));
  first.push(at(463, 23, "Page 1 of 9"));
  pages.push(first);

  const table = (title: string, rows: readonly Row[], total: number) => {
    const columns = () => line(at(36, y, "DATE"), at(84, y, "DESCRIPTION"), at(503, y, "AMOUNT"));
    let onPage = 0;
    let open = false;
    const openBracket = (continued: boolean) => {
      page.push(at(30, y, `*start*section_${++marks}`));
      y -= 20;
      if (continued) page.push(at(286, y + 5, "(continued)"));
      line(at(34, y, title));
      columns();
      open = true;
      onPage = 0;
    };
    const closeBracket = () => {
      y -= 4;
      page.push(at(30, y, `*end*section_${++marks}x`));
      y -= 8;
      open = false;
    };
    room(90);
    openBracket(false);
    for (const r of rows) {
      if (onPage === perPage) {
        closeBracket();
        newPage();
        openBracket(true);
      }
      line(at(34, y, r.date), at(84, y, r.text), ending(533, y, onPage === 0 ? dollars(r.cents) : plain(r.cents)));
      for (const more of r.more ?? []) line(at(84, y, more));
      onPage++;
    }
    if (open) {
      line(at(35, y, `Total ${title === "ATM & DEBIT CARD WITHDRAWALS" ? "ATM & Debit Card Withdrawals" : Object.values(LABELS)[Object.values(TITLES).indexOf(title as never)]}`), ending(533, y, dollars(total)));
      closeBracket();
    }
  };

  for (const a of f.accounts) {
    newPage();
    const { summary, closingCents } = summaryOf(a);
    bracket("account_header", () => {
      line(at(39, y, a.name));
      line(at(39, y, "ACME SNACKS LLC"), at(380, y, "Account Number:"), at(453, y, a.number));
    });
    const savings = /SAVINGS/.test(a.name);
    bracket("summary", () => {
      line(at(38, y, savings ? "SAVINGS SUMMARY" : "CHECKING SUMMARY"));
      line(at(344, y, "AMOUNT"));
      line(at(37, y, "Beginning Balance"), ending(374, y, dollars(a.openingCents)));
      for (const k of KINDS) if (summary[k]) line(at(37, y, LABELS[k]), ending(374, y, plain(summary[k])));
      line(at(37, y, "Ending Balance"), ending(374, y, dollars(closingCents)));
      line(at(37, y, "Annual Percentage Yield Earned This Period"), ending(371, y, "0.01%"));
    });
    if (a.detail) {
      bracket("transaction_detail", () => {
        line(at(34, y, "TRANSACTION DETAIL"));
        line(at(36, y, "DATE"), at(78, y, "DESCRIPTION"), at(430, y, "AMOUNT"), at(498, y, "BALANCE"));
        line(at(85, y, "Beginning Balance"), ending(532, y, dollars(a.openingCents)));
        let balance = a.openingCents;
        for (const r of a.detail!) line(at(34, y, r.date), at(78, y, r.text), ending(460, y, plain(r.cents)), ending(532, y, plain((balance += r.cents))));
        line(at(85, y, "Ending Balance"), ending(532, y, dollars(closingCents)));
      });
      continue;
    }
    for (const k of KINDS) {
      const rows = a.sections[k];
      if (!rows?.length) continue;
      if (k !== "checks") {
        table(TITLES[k], rows, sum(rows));
        continue;
      }
      room(90);
      bracket("checks", () => {
        line(at(34, y, "CHECKS PAID"));
        line(at(36, y, "CHECK NO."), at(120, y, "DESCRIPTION"), at(420, y, "DATE PAID"), at(503, y, "AMOUNT"));
        for (const r of rows) line(at(36, y, r.text), at(95, y, "^"), at(440, y, r.date), ending(533, y, dollars(r.cents)));
        line(at(35, y, "Total Checks Paid"), ending(533, y, dollars(sum(rows))));
        line(at(36, y, "^ An image of this check is available online."));
      });
    }
    if (a.sections.deposits?.length) {
      room(70);
      bracket("daily_balance", () => {
        line(at(34, y, "DAILY ENDING BALANCE"));
        line(at(36, y, "DATE"), at(150, y, "AMOUNT"));
        // one day, the last: everything has posted by then
        line(at(36, y, to.startsWith("January") ? "01/09" : "02/06"), ending(180, y, dollars(closingCents)));
      });
    }
  }
  // legal text in a bracket of its own: nothing in it is a row
  room(60);
  bracket("legal", () => {
    line(at(36, y, "IN CASE OF ERRORS: call 1-800-000-0000 before 01/09. $25.00"));
  });
  flush();
  return pages;
}

export const buildChaseChecking = (f: CheckingFixture, perPage?: number) => toPdf(checkingPages(f, perPage));

// ---- two consecutive invented statements of the same two accounts, the first crossing the new year ----

export const CHECKING_DEC: CheckingFixture = {
  period: ["December 9, 2025", "January 9, 2026"],
  accounts: [
    {
      name: "CHASE EXAMPLE BUSINESS CHECKING",
      number: "000000111113333",
      openingCents: 1_000_000,
      sections: {
        deposits: [
          { date: "12/10", text: "Example Pay Payout ID: 1000000001", cents: 250_000 },
          { date: "01/02", text: "Zelle Payment From Pat Example 00000000001", cents: 12_345 },
          { date: "01/05", text: "Card Purchase Return 01/03 Example Hardware TX Card 0000", cents: 500 },
          { date: "01/08", text: "Remote Deposit 1", cents: 100_000 },
        ],
        checks: [{ date: "12/15", text: "1001", cents: 45_000 }, { date: "01/07", text: "1002", cents: 100 }],
        card: [
          { date: "12/10", text: "Card Purchase 12/08 Example Market TX Card 0000", cents: 4_599 },
          { date: "01/02", text: "Card Purchase With Pin 12/31 Example Fuel TX Card 0000", cents: 6_000 }, // bought last year, posted in this one
          { date: "01/05", text: "Recurring Card Purchase 01/04 Example Software 555-0100 CA", cents: 1_500, more: ["Card 0000"] },
          { date: "01/06", text: "ATM Withdrawal 01/06 100 Example St TX Card 0000", cents: 20_000 },
        ],
        electronic: [{ date: "12/29", text: "12/29 Online Payment 100 To Example Landlord", cents: 300_000 }, { date: "01/09", text: "Example Power Web Pay ID: 0000000001", cents: 8_912 }],
        fees: [{ date: "01/09", text: "Monthly Service Fee", cents: 1_500 }],
      },
    },
    { name: "CHASE EXAMPLE SAVINGS", number: "000000111114444", openingCents: 500, sections: {} },
  ],
};

export const CHECKING_JAN: CheckingFixture = {
  period: ["January 10, 2026", "February 6, 2026"],
  accounts: [
    { name: "CHASE EXAMPLE BUSINESS CHECKING", number: "000000111113333", openingCents: summaryOf(CHECKING_DEC.accounts[0]).closingCents, sections: { deposits: [{ date: "01/12", text: "Remote Deposit 1", cents: 100 }] } },
    {
      name: "CHASE EXAMPLE SAVINGS",
      number: "000000111114444",
      openingCents: summaryOf(CHECKING_DEC.accounts[1]).closingCents,
      sections: {},
      detail: [{ date: "01/15", text: "Online Transfer From Chk ...3333", cents: 48_000 }, { date: "02/02", text: "02/02 Online Transfer To Chk ...3333", cents: -47_500 }],
    },
  ],
};
