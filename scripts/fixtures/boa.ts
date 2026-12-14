// Invented Bank of America checking statements, laid out like the real ones: every name, number and amount is made up.
// buildBoa() returns the PDF bytes, so tests go through the same text extraction as a real file.

type Text = { x: number; y: number; text: string };
type Page = Text[];

export type FixtureRow = { date: string; text: string | string[]; cents: number; more?: string[] }; // cents as printed
export type FixtureCheck = { date: string; number: string; cents: number };
export type Fixture = {
  period: [string, string]; // "January 1, 2023"
  account: string; // "0000 1111 2222"
  openingCents: number;
  deposits: FixtureRow[];
  withdrawals: FixtureRow[];
  cards: { card: string; rows: FixtureRow[] }[];
  checks: FixtureCheck[];
  fees: FixtureRow[];
  ledger: [string, number][]; // MM/DD, cents
};

const SIZE = 7;
const CHAR = SIZE * 0.6; // Courier: every glyph is the same width
const at = (x: number, y: number, text: string): Text => ({ x, y, text });
const ending = (right: number, y: number, text: string): Text => at(right - text.length * CHAR, y, text);
const plain = (cents: number) => `${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100).toLocaleString("en-US")}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
const dollars = (cents: number) => plain(cents).replace(/^(-?)/, "$1$$");
const sum = (xs: { cents: number }[]) => xs.reduce((n, x) => n + x.cents, 0);

export function totals(f: Fixture) {
  const withdrawals = [...f.withdrawals, ...f.cards.flatMap((c) => c.rows)];
  const summary = { deposits: sum(f.deposits), withdrawals: sum(withdrawals), checks: sum(f.checks), fees: sum(f.fees) };
  return { summary, debits: withdrawals.length + f.checks.length + f.fees.length, closingCents: f.openingCents + summary.deposits + summary.withdrawals + summary.checks + summary.fees };
}

/** `perPage` keeps pages short so that sections run over, as they do on a long statement. */
export function boaPages(f: Fixture, perPage = 3): Page[] {
  const { summary, debits, closingCents } = totals(f);
  const [from, to] = f.period;
  const pages: Page[] = [];
  let page: Page = [];
  let y = 0;

  const first: Page = [at(36, 740, "Bank of America"), at(36, 454, `for ${from} to ${to}`), at(378, 454, `Account number: ${f.account}`), at(36, 420, "Account summary")];
  const line = (yy: number, label: string, value: number, format = plain) => first.push(at(36, yy, label), ending(345, yy, format(value)));
  line(404, `Beginning balance on ${from}`, f.openingCents, dollars);
  line(390, "Deposits and other credits", summary.deposits);
  line(376, "Withdrawals and other debits", summary.withdrawals);
  line(362, "Checks", summary.checks);
  line(348, "Service fees", summary.fees);
  line(334, `Ending balance on ${to}`, closingCents, dollars);
  [`# of deposits/credits: ${f.deposits.length}`, `# of withdrawals/debits: ${debits}`, "# of items-previous cycle: 99", "# of days in cycle: 31"].forEach((t, i) => first.push(at(363.6, 401 - i * 13, t)));
  first.push(ending(576, 11, "Page 1 of 9"));
  pages.push(first);
  // a notice page: dates, months and amounts that are not rows
  pages.push([at(36, 700, "IMPORTANT INFORMATION: BANK DEPOSIT ACCOUNTS"), at(36, 680, "Effective March 1, 2023 the fee of $25.00 changes."), at(36, 660, "01/15/23 is an example date in a notice."), ending(576, 9, "Page 2 of 9")]);

  const newPage = () => {
    if (page.length) pages.push([...page, ending(576, 9, `Page ${pages.length + 1} of 9`)]);
    page = [at(36, 756, "ACME SNACKS LLC"), at(151.9, 756, "!"), at(160.9, 756, `Account # ${f.account}`), at(300, 756, "!"), at(309, 756, `${from} to ${to}`)];
    if (pages.length % 2 === 0) page.push(at(399, 772, "Your checking account"));
    y = 720;
  };
  const columns = () => {
    page.push(at(36, y, "Date"), at(90.8, y, "Description"), at(548, y, "Amount"));
    y -= 16;
  };
  const row = (r: FixtureRow) => {
    page.push(at(36, y, r.date), ending(576, y, plain(r.cents)));
    const parts = typeof r.text === "string" ? [r.text] : r.text;
    parts.forEach((p, i) => page.push(at(90.8 + i * 160, y, p)));
    for (const more of r.more ?? []) page.push(at(90.8, (y -= 10.8), more));
    y -= 15;
  };
  const total = (label: string, cents: number) => {
    page.push(at(36, y, label), ending(576, y, dollars(cents)));
    y -= 30;
  };

  const section = (title: string, rows: FixtureRow[], label: string, cents: number, cards: Fixture["cards"] = []) => {
    let onPage = 0;
    const open = (continued: boolean) => {
      newPage();
      page.push(at(36, y, continued ? `${title} - continued` : title));
      y -= 20;
      columns();
      onPage = 0;
    };
    const put = (r: FixtureRow) => {
      if (onPage === perPage) {
        // some statements print a tracking code on that line and an advertisement below it
        page.push(at(7, 40, "ADV_SAMPLE_1"), ending(577, 40, "continued on the next page"));
        page.push(at(183, 31, "Earn rewards on every purchase"), at(175, 23, "Terms apply, see the website for $5.00 off"));
        open(true);
      }
      row(r);
      onPage++;
    };
    open(false);
    rows.forEach(put);
    for (const c of cards) {
      page.push(at(36, y, `Card account # XXXX XXXX XXXX ${c.card}`));
      y -= 15;
      c.rows.forEach(put);
      page.push(at(36, y, `Subtotal for card account # XXXX XXXX XXXX ${c.card}`), ending(576, y, dollars(sum(c.rows))));
      y -= 15;
    }
    total(label, cents);
  };

  section("Deposits and other credits", f.deposits, "Total deposits and other credits", summary.deposits);
  section("Withdrawals and other debits", f.withdrawals, "Total withdrawals and other debits", summary.withdrawals, f.cards);

  // one check prints a single column, with its totals under it
  if (f.checks.length === 1) {
    const [c] = f.checks;
    newPage();
    page.push(at(36, y, "Checks"));
    y -= 20;
    page.push(at(36, y, "Date"), at(90, y, "Check #"), at(244.7, y, "Amount"));
    y -= 15;
    page.push(at(36, y, c.date), at(90, y, c.number), ending(271, y, plain(c.cents)));
    page.push(at(36, (y -= 15), "Total checks"), ending(271, y, dollars(summary.checks)));
    page.push(at(36, (y -= 15), "Total # of checks"), ending(271, y, "1"));
  } else if (f.checks.length) {
    newPage();
    page.push(at(36, y, "Checks"));
    y -= 20;
    page.push(at(36, y, "Date"), at(90, y, "Check #"), at(244.7, y, "Amount"), at(341.2, y, "Date"), at(396, y, "Check #"), at(549.8, y, "Amount"));
    y -= 15;
    for (let i = 0; i < f.checks.length; i += 2) {
      f.checks.slice(i, i + 2).forEach((c, side) => page.push(at(side ? 341.2 : 36, y, c.date), at(side ? 395.2 : 90, y, c.number), ending(side ? 576 : 271, y, plain(c.cents))));
      y -= 15;
    }
    page.push(at(341.2, y, "Total checks"), ending(576, y, dollars(summary.checks)));
    y -= 15;
    page.push(at(341.2, y, "Total # of checks:"), ending(576, y, String(f.checks.length)));
    y -= 15;
    page.push(at(36, y, "*"), at(46, y, "There is a gap in sequential check numbers"));
  }

  newPage();
  page.push(at(36, y, "Service fees"));
  y -= 20;
  page.push(at(46.8, y, "Your Overdraft and NSF fees for this statement period and year to date are shown below."));
  page.push(at(206, (y -= 20), "Total for this period"), at(341.4, y, "Total year-to-date"));
  page.push(at(46.8, (y -= 14), "Total Overdraft fees"), at(206, y, "$0.00"), at(341.4, y, "$35.00"));
  page.push(at(36, (y -= 20), "The year to date figure includes fees through 12/31/22."));
  y -= 24;
  if (f.fees.length) {
    page.push(at(36, y, "Date"), at(90.8, y, "Transaction description"), at(548, y, "Amount"));
    y -= 16;
    f.fees.forEach(row);
    total("Total service fees", summary.fees);
    page.push(at(36, y, "Note your Ending Balance already reflects these fees."));
    y -= 30;
  }

  page.push(at(36, y, "Daily ledger balances"));
  y -= 20;
  for (const x of [36, 221.4, 406.8]) page.push(at(x, y, "Date"), at(x + 60, y, "Balance ($)"));
  for (let i = 0; i < f.ledger.length; i += 3) {
    y -= 14;
    f.ledger.slice(i, i + 3).forEach(([date, cents], c) => page.push(at([36, 221.4, 406.8][c], y, date), ending([205.5, 390.9, 576][c], y, plain(cents))));
  }
  newPage();
  page.push(at(200, 400, "This page intentionally left blank"));
  newPage();
  page.push(at(36, y, "Check images"), at(36, (y -= 20), "Check number: 1001 | Amount: $10.00"), at(36, (y -= 14), "01/09/23"), ending(576, y, "10.00"));
  newPage();
  return pages;
}

export function toPdf(pages: Page[], [width, height] = [612, 792]): Uint8Array {
  const esc = (s: string) => s.replace(/[\\()]/g, "\\$&");
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>"];
  const kids: string[] = [];
  for (const page of pages) {
    const stream = page.map((t) => `BT /F1 ${SIZE} Tf ${t.x.toFixed(2)} ${t.y.toFixed(2)} Td (${esc(t.text)}) Tj ET`).join("\n");
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${objects.length} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;

  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return start;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

// ---- two consecutive invented statements ----

const january: Fixture = {
  period: ["January 1, 2023", "January 31, 2023"],
  account: "0000 1111 2222",
  openingCents: 1_000_000,
  deposits: [
    { date: "01/03/23", text: ["PAYOUTCO DES:TRANSFER", "ID:0001", "XX"], cents: 250_000, more: ["CO ID:9990001111 CCD"] },
    { date: "01/05/23", text: "Counter Credit", cents: 1_234 },
    { date: "01/09/23", text: "WIRE IN FROM EXAMPLE FOODS", cents: 400_000, more: ["SEQ 000000 INVOICE 12/30/22 1,500.00", "ORIG EXAMPLE FOODS INC", "/BNFD/ID-0-000-0"] },
    { date: "01/17/23", text: "Zelle payment from A CUSTOMER", cents: 9_900 },
  ],
  withdrawals: [
    { date: "01/04/23", text: "EXAMPLE SUPPLY DES:PAYMENT", cents: -120_050, more: ["ID:77 CO ID:1112223333"] },
    { date: "01/06/23", text: "Zelle payment to A LANDLORD", cents: -300_000 },
    { date: "01/20/23", text: "PAYROLLCO DES:TAX", cents: -45_678 },
    { date: "01/31/23", text: "Online Banking transfer to SAV 3333", cents: -50_000 },
  ],
  cards: [
    { card: "4444", rows: [{ date: "01/10/23", text: "CHECKCARD 0109 HARDWARE STORE", cents: -8_912, more: ["0000 XXXXXXXXXXXX4444 RECURRING"] }, { date: "01/12/23", text: "PURCHASE 0112 FUEL", cents: -6_500 }] },
    { card: "5555", rows: [{ date: "01/13/23", text: "CHECKCARD 0112 PRINT SHOP", cents: -2_099 }] },
  ],
  checks: [{ date: "01/09/23", number: "1001", cents: -1_000 }, { date: "01/11/23", number: "1003*", cents: -225_000 }, { date: "01/24/23", number: "1004", cents: -7_550 }],
  fees: [{ date: "01/18/23", text: "Wire Transfer Fee", cents: -1_500 }, { date: "01/31/23", text: "Monthly Maintenance Fee", cents: -1_600 }],
  ledger: [],
};

const february: Fixture = {
  period: ["February 1, 2023", "February 28, 2023"],
  account: january.account,
  openingCents: totals(january).closingCents,
  deposits: [{ date: "02/02/23", text: "PAYOUTCO DES:TRANSFER", cents: 180_000 }],
  withdrawals: [{ date: "02/03/23", text: "EXAMPLE SUPPLY DES:PAYMENT", cents: -99_999 }],
  cards: [],
  checks: [{ date: "02/06/23", number: "1005", cents: -10_000 }],
  fees: [],
  ledger: [],
};

/** The daily balances a bank would print: the balance at the end of each day with activity. */
function withLedger(f: Fixture): Fixture {
  const rows = [...f.deposits, ...f.withdrawals, ...f.cards.flatMap((c) => c.rows), ...f.checks, ...f.fees];
  const days = [...new Set(rows.map((r) => r.date.slice(0, 5)))].sort();
  return { ...f, ledger: days.map((d) => [d, f.openingCents + sum(rows.filter((r) => r.date.slice(0, 5) <= d))]) };
}

export const JANUARY = withLedger(january);
export const FEBRUARY = withLedger(february);
export const buildBoa = (f: Fixture, perPage?: number) => toPdf(boaPages(f, perPage));
