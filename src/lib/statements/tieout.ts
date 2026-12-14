// Does a parsed statement add up? Every check is to the cent. Any failure here blocks an import; the daily balances are an
// extra look that reports but does not block. Messages carry differences and counts, never the statement's own figures.
import { CARD_TYPES, CHECKING_SECTIONS, SECTIONS, type BoaStatement, type ChaseCheckingStatement, type ChaseStatement, type ParsedStatement, type Section } from "@/lib/statements/types";

export type Check = { name: string; ok: boolean; detail?: string };
export type TieOut = { ok: boolean; checks: Check[]; extra: Check[]; rowCounts: Record<string, number> };

const money = (c: number) => `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const equal = (name: string, got: number, want: number): Check => ({ name, ok: got === want, ...(got === want ? {} : { detail: `off by ${money(got - want)}` }) });

export function tieOut(s: ParsedStatement): TieOut {
  return s.format === "boa-checking" ? tieOutChecking(s) : s.format === "chase-card" ? tieOutCard(s) : tieOutChaseChecking(s);
}

/** The checks every format ends with. */
const readChecks = (s: ParsedStatement): Check[] => [
  { name: "page headers name the same account", ok: s.headersMatch },
  { name: "every line in the sections was read", ok: !s.problems.length, ...(s.problems.length ? { detail: s.problems.join("; ") } : {}) },
];

function tieOutCard(s: ChaseStatement): TieOut {
  const rowsOf = (k: string) => s.rows.filter((r) => r.section === k);
  const checks: Check[] = [
    equal("summary: previous + lines = new balance", s.openingCents + sum(CARD_TYPES.map((k) => s.summary[k])), s.closingCents),
    equal("rows: previous + every row = new balance", s.openingCents + sum(s.rows.map((r) => r.amountCents)), s.closingCents),
    ...CARD_TYPES.map((k) => equal(`${k}: rows = summary`, sum(rowsOf(k).map((r) => r.amountCents)), s.summary[k])),
    ...s.cardTotals.map((c, i) => equal(`card total ${i + 1} (page ${c.page})`, c.rowsCents, c.printedCents)),
    ...readChecks(s),
  ];
  const rowCounts = Object.fromEntries(CARD_TYPES.map((k) => [k, rowsOf(k).length]));
  return { ok: checks.every((c) => c.ok), checks, extra: [], rowCounts };
}

function tieOutChaseChecking(s: ChaseCheckingStatement): TieOut {
  // as printed: money in positive
  const printed = (rows: ChaseCheckingStatement["rows"]) => -sum(rows.map((r) => r.amountCents)) || 0;
  const rowCounts: Record<string, number> = {};
  const checks: Check[] = [
    equal("summary: beginning + sections = ending", s.openingCents + sum(CHECKING_SECTIONS.map((k) => s.summary[k])), s.closingCents),
    equal("rows: beginning + every row = ending", s.openingCents + printed(s.rows), s.closingCents),
  ];
  // one table of signed rows: there are no sections to compare, so money in, money out and the running balance are
  const detail = s.rows.filter((r) => r.section === "detail");
  if (detail.length) {
    const lines = CHECKING_SECTIONS.map((k) => s.summary[k]);
    const moved = s.rows.map((r) => -r.amountCents || 0);
    checks.push(equal("money in: rows = summary", sum(moved.filter((c) => c > 0)), sum(lines.filter((c) => c > 0))));
    checks.push(equal("money out: rows = summary", sum(moved.filter((c) => c < 0)), sum(lines.filter((c) => c < 0))));
    let balance = s.openingCents;
    let off = 0;
    for (const r of s.rows) {
      balance -= r.amountCents;
      if (r.balanceCents !== balance) off++;
      balance = r.balanceCents ?? balance;
    }
    checks.push({ name: "running balance after every row", ok: !off, ...(off ? { detail: `${off} rows differ` } : {}) });
    rowCounts.detail = detail.length;
  }
  for (const k of detail.length ? [] : CHECKING_SECTIONS) {
    const rows = s.rows.filter((r) => r.section === k);
    rowCounts[k] = rows.length;
    checks.push(equal(`${k}: rows = summary`, printed(rows), s.summary[k]));
    const total = s.sectionTotals[k];
    // the Total line is printed unsigned
    if (total !== undefined) checks.push(equal(`${k}: rows = section total`, Math.abs(printed(rows)), Math.abs(total)));
    else if (s.summary[k] !== 0 || rows.length) checks.push({ name: `${k}: rows = section total`, ok: false, detail: "no total line found" });
  }
  if (s.table) {
    checks.push(equal("first page: beginning balance = account summary", s.table.openingCents, s.openingCents));
    checks.push(equal("first page: ending balance = account summary", s.table.closingCents, s.closingCents));
  }
  if (s.tableTotal) {
    checks.push(equal("first page: beginning balances = total", s.tableTotal.openingOffCents, 0));
    checks.push(equal("first page: ending balances = total", s.tableTotal.closingOffCents, 0));
  }
  checks.push(...readChecks(s));

  const extra: Check[] = [];
  if (s.dailyBalances.length) {
    const off = s.dailyBalances.filter((d) => s.openingCents + printed(s.rows.filter((r) => r.date <= d.date)) !== d.balanceCents);
    extra.push({ name: `daily ending balances (${s.dailyBalances.length} days)`, ok: !off.length, ...(off.length ? { detail: `${off.length} days differ` } : {}) });
  }
  return { ok: checks.every((c) => c.ok), checks, extra, rowCounts };
}

function tieOutChecking(s: BoaStatement): TieOut {
  const inSection = (k: Section) => s.rows.filter((r) => r.section === k);
  // rows as the statement prints them: money in positive
  const printed = (k: Section) => -sum(inSection(k).map((r) => r.amountCents)) || 0;
  const rowCounts = Object.fromEntries(SECTIONS.map((k) => [k, inSection(k).length])) as Record<Section, number>;

  const checks: Check[] = [
    equal("summary: beginning + sections = ending", s.openingCents + sum(SECTIONS.map((k) => s.summary[k])), s.closingCents),
    equal("rows: beginning + every row = ending", s.openingCents - sum(s.rows.map((r) => r.amountCents)), s.closingCents),
  ];
  for (const k of SECTIONS) {
    checks.push(equal(`${k}: rows = summary`, printed(k), s.summary[k]));
    const total = s.sectionTotals[k];
    if (total !== undefined) checks.push(equal(`${k}: rows = section total`, printed(k), total));
    // a section with nothing in it prints no total
    else if (s.summary[k] !== 0 || rowCounts[k]) checks.push({ name: `${k}: rows = section total`, ok: false, detail: "no total line found" });
    const count = s.printedCounts[k];
    if (count !== undefined) checks.push({ name: `${k}: row count = printed count`, ok: count === rowCounts[k], ...(count === rowCounts[k] ? {} : { detail: `${rowCounts[k]} rows, ${count} printed` }) });
  }
  if (s.printedDebitCount !== undefined) {
    const debits = rowCounts.withdrawals + rowCounts.checks + rowCounts.fees;
    const ok = debits === s.printedDebitCount;
    checks.push({ name: "withdrawals + checks + fees: row count = printed count", ok, ...(ok ? {} : { detail: `${debits} rows, ${s.printedDebitCount} printed` }) });
  }
  s.cardSubtotals.forEach((c, i) => checks.push(equal(`card subtotal ${i + 1} (page ${c.page})`, c.rowsCents, c.printedCents)));
  checks.push(...readChecks(s));

  const extra: Check[] = [];
  if (s.dailyBalances.length) {
    const off = s.dailyBalances.filter((d) => s.openingCents - sum(s.rows.filter((r) => r.date <= d.date).map((r) => r.amountCents)) !== d.balanceCents);
    extra.push({ name: `daily ledger balances (${s.dailyBalances.length} days)`, ok: !off.length, ...(off.length ? { detail: `${off.length} days differ` } : {}) });
  }
  return { ok: checks.every((c) => c.ok), checks, extra, rowCounts };
}

export type Link = { from: ParsedStatement; to: ParsedStatement; ok: boolean; detail?: string; /** the card or account number changed between the two */ renumbered?: boolean };

/** Statements of one account that follow each other: the second starts where the first ended. */
export function chain(statements: readonly ParsedStatement[]): Link[] {
  const account = (s: ParsedStatement) => `${s.format} ${s.last4}`;
  const sorted = [...statements].sort((a, b) => account(a).localeCompare(account(b)) || a.periodStart.localeCompare(b.periodStart));
  const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const links: Link[] = sorted.flatMap((to, i) => {
    const from = sorted[i - 1];
    if (!from || account(from) !== account(to)) return [];
    if (nextDay(from.periodEnd) !== to.periodStart) return [{ from, to, ok: false, detail: "the periods are not consecutive" }];
    const gap = to.openingCents - from.closingCents;
    return [{ from, to, ok: gap === 0, ...(gap ? { detail: `off by ${money(gap)}` } : {}) }];
  });
  // A replaced card: the first statement under a new number carries on from the last one under the old. Linked only when
  // exactly one statement of the same kind ends the day before with that balance.
  const followed = new Set(links.map((l) => l.from));
  const following = new Set(links.map((l) => l.to));
  for (const to of sorted.filter((s) => !following.has(s))) {
    const before = sorted.filter((from) => !followed.has(from) && to.format === "chase-card" && from.format === to.format && from.last4 !== to.last4 && nextDay(from.periodEnd) === to.periodStart && from.closingCents === to.openingCents);
    if (before.length !== 1) continue;
    followed.add(before[0]);
    links.push({ from: before[0], to, ok: true, renumbered: true });
  }
  return links;
}
