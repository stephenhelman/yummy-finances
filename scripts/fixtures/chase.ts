// Invented Chase credit card statements, laid out like the real ones: every name, number and amount is made up. Bold text is
// drawn twice, as in the real files. buildChase() returns PDF bytes, so tests go through the same extraction as a real file.
import { toPdf } from "./boa";

type Text = { x: number; y: number; text: string };
type Page = Text[];

export type CardFixtureRow = { date: string; text: string; cents: number; marked?: boolean; more?: string[]; foreign?: string; /** the currency line indented */ indented?: boolean; /** ticket details: the travel date, then a line per flight */ flights?: string[] };
export type ChaseFixture = {
  period: [string, string]; // "12/05/25"
  last4: string;
  previousCents: number;
  cardholders: { name: string; card: string; rows: CardFixtureRow[] }[];
  /** Interest and fees listed after the cardholder blocks, under their own sub-heading, on the next page. */
  after: CardFixtureRow[];
};

const SIZE = 7;
const CHAR = SIZE * 0.6; // Courier: every glyph is the same width
const at = (x: number, y: number, text: string): Text => ({ x, y, text });
const bold = (x: number, y: number, text: string): Text[] => [at(x, y, text), at(x + 0.1, y, text)];
const ending = (right: number, y: number, text: string): Text => at(right - text.length * CHAR, y, text);
const plain = (cents: number) => `${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100).toLocaleString("en-US")}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
const sum = (xs: readonly { cents: number }[]) => xs.reduce((n, x) => n + x.cents, 0);

export const allRows = (f: ChaseFixture) => [...f.cardholders.flatMap((c) => c.rows), ...f.after];

export function cardTotals(f: ChaseFixture) {
  const rows = allRows(f);
  const interest = rows.filter((r) => /INTEREST CHARGE/.test(r.text));
  const fees = rows.filter((r) => / FEE$/.test(r.text));
  const credits = rows.filter((r) => r.cents < 0);
  const purchases = rows.filter((r) => r.cents > 0 && !interest.includes(r) && !fees.includes(r));
  const summary = { credits: sum(credits), purchases: sum(purchases), cashAdvances: 0, balanceTransfers: 0, fees: sum(fees), interest: sum(interest) };
  return { summary, closingCents: f.previousCents + sum(rows) };
}

export function chasePages(f: ChaseFixture): Page[] {
  const { summary, closingCents } = cardTotals(f);
  const [from, to] = f.period;
  const money = (c: number, sign = "") => `${c < 0 ? "-" : c > 0 ? sign : ""}$${plain(Math.abs(c))}`;
  const header = (): Page => [...bold(188.6, 988, "Manage your account online:"), at(336.4, 988, "Customer Service:")];
  const footer = (n: number): Page => [at(25.9, 21, "ACME SNACKS"), at(248.1, 21, `Page ${n} of 4`), at(407, 21, "Statement Date:"), at(474.2, 21, to), at(19.4, 10, "0000001 MA 1 0 00 000000 000000000000000")];

  const first: Page = [...header(), at(162, 946, "New Balance"), at(162, 932, money(closingCents)), ...bold(18, 739, "ACCOUNT SUMMARY")];
  first.push(at(18, 725.7, `Account Number: XXXX XXXX XXXX ${f.last4}`), at(271.9, 725.7, "Earn 5 points for each $1 spent, up to $1,500."));
  const line = (y: number, label: string, value: string) => first.push(at(18, y, label), ending(248, y, value), at(271.9, y, "Promotional text with $99.00 in it."));
  line(712, "Previous Balance", money(f.previousCents));
  line(700, "Payment, Credits", money(summary.credits));
  line(688, "Purchases", money(summary.purchases, "+"));
  line(676, "Cash Advances", money(summary.cashAdvances));
  line(664, "Balance Transfers", money(summary.balanceTransfers));
  line(652, "Fees Charged", money(summary.fees));
  line(640, "Interest Charged", money(summary.interest, "+"));
  line(626.6, "New Balance", money(closingCents));
  line(614.4, "Opening/Closing Date", `${from} - ${to}`);
  line(590, "Available Credit", "$1,000");
  // the payment coupon repeats the balance and the account number
  first.push(at(270.2, 180, "New Balance:"), ending(505.9, 180, money(closingCents)), at(307.9, 152, "Account number: XXXX XXXX XXXX 0000"), ...footer(1));

  const legal: Page = [at(50, 900, "Information About Your Account"), at(50, 880, "Payments received after 01/02 at 5 p.m. are credited the next day. $25.00"), ...footer(2)];

  let page: Page = [];
  let y = 0;
  const pages: Page[] = [first, legal];
  const openPage = () => {
    page = [...header(), ...bold(25.9, 920, "ACCOUNT ACTIVITY"), at(36.7, 903, "Date of"), at(28.8, 893, "Transaction"), at(182.1, 891, "Merchant Name or Transaction Description"), ending(485.1, 891, "$ Amount")];
    y = 865.6;
  };
  const row = (r: CardFixtureRow) => {
    page.push(at(26.6, y, r.date), at(r.marked ? 107.2 : 111.6, y, `${r.marked ? "& " : ""}${r.text}`), ending(485.6, y, plain(r.cents)));
    for (const more of r.more ?? []) page.push(at(111.6, (y -= 10), more));
    if (r.foreign) {
      page.push(at(r.indented ? 115 : 26.6, (y -= 10), r.date), at(r.indented ? 143 : 111.6, y, r.foreign));
      page.push(at(r.indented ? 126 : 111.6, (y -= 10), "10.00 X 1.100000000 (EXCHG RATE)"));
    }
    (r.flights ?? []).forEach((leg, i) => page.push(at(i ? 117 : 87, (y -= i ? 13.9 : 9.2), leg)));
    y -= 12.9;
  };

  openPage();
  for (const c of f.cardholders) {
    c.rows.forEach(row);
    const total = sum(c.rows);
    page.push(at(125, y + 3, c.name), at(125, y - 6, `TRANSACTIONS THIS CYCLE (CARD ${c.card}) $${plain(Math.abs(total)).replace(/,/g, "")}${total < 0 ? "-" : ""}`), at(125, y - 16, "INCLUDING PAYMENTS RECEIVED"));
    y -= 36;
  }
  if (f.after.length) {
    pages.push([...page, ...footer(3)]);
    openPage();
    page.push(at(25.9, y, "INTEREST CHARGED"));
    y -= 14;
    f.after.forEach(row);
  }
  page.push(at(222, (y -= 20), "2025 Totals Year-to-Date"), at(166.3, (y -= 13), "Total fees charged in 2025"), ending(365.9, y, "$12.00"));
  page.push(...bold(25.9, (y -= 40), "INTEREST CHARGES"), at(34.5, (y -= 30), "Purchases"), at(191.7, y, "29.99%(v)(d)"), ending(361.3, y, "$1,234.00"), ending(418.9, y, "$30.00"));
  pages.push([...page, ...footer(pages.length + 1)]);
  return pages;
}

export const buildChase = (f: ChaseFixture) => toPdf(chasePages(f), [522, 1008]);

// ---- two consecutive invented statements, the first crossing the new year ----

export const DECEMBER: ChaseFixture = {
  period: ["12/05/25", "01/04/26"],
  last4: "7777",
  previousCents: 500_000,
  cardholders: [
    {
      name: "PAT EXAMPLE",
      card: "7777",
      rows: [
        { date: "12/10", text: "Payment Thank You-Mobile", cents: -300_000, marked: true },
        { date: "12/03", text: "EXAMPLE HARDWARE 555-0100 TX", cents: 4_599 }, // bought before the cycle, posted in it
        { date: "12/28", text: "EXAMPLE MARKET *ORDER", cents: 12_000, marked: true, more: ["Order Number 000-0000000"] },
        { date: "01/02", text: "EXAMPLE CAFE PARIS", cents: 1_100, foreign: "EURO" },
      ],
    },
    { name: "SAM SAMPLE", card: "8888", rows: [{ date: "12/15", text: "EXAMPLE FUEL", cents: 6_000 }, { date: "01/03", text: "EXAMPLE FUEL REFUND", cents: -1_000 }] },
  ],
  after: [{ date: "01/04", text: "PURCHASE INTEREST CHARGE", cents: 8_321 }, { date: "01/04", text: "LATE FEE", cents: 4_000 }],
};

// as on a statement with one cardholder: the interest is the last row of the block, and counts in its total
export const JANUARY_CARD: ChaseFixture = {
  period: ["01/05/26", "02/04/26"],
  last4: "7777",
  previousCents: cardTotals(DECEMBER).closingCents,
  cardholders: [{ name: "PAT EXAMPLE", card: "7777", rows: [{ date: "01/09", text: "Payment Thank You-Mobile", cents: -200_000 }, { date: "01/20", text: "EXAMPLE PRINT SHOP", cents: 99 }, { date: "02/04", text: "PURCHASE INTEREST CHARGE", cents: 5_000 }] }],
  after: [],
};

// a personal card: a foreign purchase with an indented currency line, and an airline ticket with its flights listed
export const PERSONAL: ChaseFixture = {
  period: ["12/24/25", "01/23/26"],
  last4: "4242",
  previousCents: 10_000,
  cardholders: [
    {
      name: "PAT EXAMPLE",
      card: "4242",
      rows: [
        { date: "12/28", text: "EXAMPLE HOTEL", cents: 1_100, foreign: "EURO", indented: true },
        { date: "01/02", text: "EXAMPLE AIR 0000000000000 555-0100 TX", cents: 45_000, flights: ["260115 1 Y ABC DEF", "2 Y DEF GHI", "3 K GHI ABC"] },
        { date: "01/03", text: "EXAMPLE CAFE", cents: 500 },
      ],
    },
  ],
  after: [],
};
