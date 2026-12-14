// What importing a saved statement would do, and what stops it. Pure: the preview shows this and the import computes it again,
// from current data, inside its own transaction.
import { normalizeDescriptor } from "@/lib/rules/normalize";
import { intervalsOf, monthCover, type Cover, type Interval } from "@/lib/statements/coverage";
import { MATCH_DAYS, addDays, dayNumber, matchRows, type PlaidSide } from "@/lib/statements/match";

export type PlanLine = { id: string; lineNo: number; date: string; txnDate?: string | null; amountCents: number; description: string };
export type PlanRow = PlaidSide & { description: string };

export type PlanInput = {
  format: string;
  last4: string;
  periodStart: string;
  periodEnd: string;
  tieOutOk: boolean;
  account: { institution: string; type: string | null; mask: string | null; connected: boolean; lastSyncDay: string | null };
  /** The last four digits of the tenant's OTHER accounts. */
  otherMasks: readonly string[];
  lines: readonly PlanLine[];
  /** The account's posted Plaid rows that still count. */
  plaidRows: readonly PlanRow[];
  lockedMonths: ReadonlySet<string>;
  /** Periods of the account's other imported statements. */
  imported: readonly Interval[];
};

export type LineFate =
  | "new" // imported
  | "matched" // the bank connection has this transaction
  | "covered"; // dated where the bank connection already reaches, though it has no matching row

export type BlockCode = "tie-out" | "wrong-account-type" | "other-account" | "not-synced" | "period" | "locked" | "last4" | "differences";
export type Block = { code: BlockCode; message: string; /** what the person can tick or type to go ahead anyway */ override?: "last4" | "differences" };

export type Plan = {
  fates: Map<string, LineFate>;
  newRows: { count: number; inCents: number; outCents: number };
  overlap: null | {
    from: string;
    to: string;
    matched: number;
    statementOnly: PlanLine[];
    plaidOnly: PlanRow[];
    /** of the matched pairs, how many normalize to the same merchant; null when nothing matched */
    merchantAgreementPct: number | null;
  };
  /** Statement-only and Plaid-only rows that look like the same transaction with another date or amount. */
  conflicts: { line: PlanLine; row: PlanRow; why: "date" | "amount" }[];
  lockedMonths: { month: string; rows: number }[];
  /** Months of the period: how each is covered before and after. */
  coverage: { month: string; before: Cover; after: Cover }[];
  blocks: Block[];
};

const FORMATS: Record<string, { bank: RegExp; type: string; name: string }> = {
  "boa-checking": { bank: /bank of america/i, type: "depository", name: "a Bank of America checking or savings account" },
  "chase-card": { bank: /chase/i, type: "credit", name: "a Chase credit card" },
  "chase-checking": { bank: /chase/i, type: "depository", name: "a Chase checking or savings account" },
};

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addDays(`${m}-28`, 7).slice(0, 7)) out.push(m);
  return out;
}

export function planImport(input: PlanInput): Plan {
  const { account, lines, plaidRows, periodStart, periodEnd } = input;
  const plaidFirst = plaidRows.reduce<string | null>((min, r) => (!min || r.date < min ? r.date : min), null);

  const merchantOfLine = new Map(lines.map((l) => [l.id, normalizeDescriptor(l.description)]));
  const merchantOfRow = new Map(plaidRows.map((r) => [r.id, normalizeDescriptor(r.description)]));
  const sameMerchant = (lineId: string, rowId: string) => (merchantOfLine.get(lineId) === merchantOfRow.get(rowId) ? 1 : 0);
  const matches = matchRows(lines, plaidRows, { prefer: sameMerchant });

  const fates = new Map<string, LineFate>();
  for (const l of lines) fates.set(l.id, matches.has(l.id) ? "matched" : plaidFirst && l.date >= plaidFirst ? "covered" : "new");

  const fresh = lines.filter((l) => fates.get(l.id) === "new");
  const newRows = {
    count: fresh.length,
    inCents: -fresh.filter((l) => l.amountCents < 0).reduce((n, l) => n + l.amountCents, 0) || 0, // never -0
    outCents: fresh.filter((l) => l.amountCents > 0).reduce((n, l) => n + l.amountCents, 0),
  };

  // ---- where the statement and the bank connection cover the same days
  let overlap: Plan["overlap"] = null;
  const conflicts: Plan["conflicts"] = [];
  let unexplained = 0;
  if (plaidFirst && (periodEnd >= plaidFirst || matches.size)) {
    const from = periodStart > plaidFirst ? periodStart : plaidFirst;
    const usedRows = new Set(matches.values());
    const statementOnly = lines.filter((l) => fates.get(l.id) === "covered");
    const plaidOnly = plaidRows.filter((r) => !usedRows.has(r.id) && r.date >= from && r.date <= periodEnd);
    const agree = [...matches].filter(([line, row]) => sameMerchant(line, row)).length;
    overlap = { from, to: periodEnd, matched: matches.size, statementOnly, plaidOnly, merchantAgreementPct: matches.size ? Math.round((agree / matches.size) * 100) : null };

    const taken = new Set<string>();
    for (const line of statementOnly) {
      const near = plaidOnly.find((r) => !taken.has(r.id) && r.amountCents === line.amountCents && Math.abs(dayNumber(r.date) - dayNumber(line.date)) <= MATCH_DAYS * 2);
      const other = near ? undefined : plaidOnly.find((r) => !taken.has(r.id) && sameMerchant(line.id, r.id) && Math.abs(dayNumber(r.date) - dayNumber(line.date)) <= MATCH_DAYS);
      const row = near ?? other;
      if (!row) continue;
      taken.add(row.id);
      conflicts.push({ line, row, why: near ? "date" : "amount" });
    }

    // Explained: a statement line newer than the last sync, and a Plaid row at the edge of the period (it can be on the
    // neighbouring statement). Everything else is a difference somebody has to accept.
    const syncedThrough = account.lastSyncDay ? addDays(account.lastSyncDay, -MATCH_DAYS) : periodEnd;
    const edge = (d: string) => (periodStart >= plaidFirst && d < addDays(periodStart, MATCH_DAYS)) || d > addDays(periodEnd, -MATCH_DAYS);
    // before the first sync the history is incomplete, and that is already its own block
    if (!account.connected || account.lastSyncDay) unexplained = statementOnly.filter((l) => l.date <= syncedThrough).length + plaidOnly.filter((r) => !edge(r.date)).length;
  }

  // ---- locked months
  const perLocked = new Map<string, number>();
  for (const l of fresh) {
    const month = l.date.slice(0, 7);
    if (input.lockedMonths.has(month)) perLocked.set(month, (perLocked.get(month) ?? 0) + 1);
  }
  const lockedMonths = [...perLocked].sort().map(([month, rows]) => ({ month, rows }));

  // ---- coverage
  const had = { plaidFrom: plaidFirst, plaidTo: account.lastSyncDay, statements: input.imported };
  const before = intervalsOf(had);
  const after = [...before, { from: periodStart, to: periodEnd }];
  const coverage = monthsBetween(periodStart, periodEnd).map((month) => ({ month, before: monthCover(before, month), after: monthCover(after, month) }));

  // ---- what stops it
  const blocks: Block[] = [];
  const format = FORMATS[input.format];
  if (!input.tieOutOk) blocks.push({ code: "tie-out", message: "The statement does not add up to the cent, so nothing can be imported from it." });
  if (!format || !format.bank.test(account.institution) || account.type !== format.type) blocks.push({ code: "wrong-account-type", message: `This is a statement of ${format?.name ?? "another kind of account"}. Upload it to that account.` });
  if (account.mask !== input.last4) {
    if (input.otherMasks.includes(input.last4)) blocks.push({ code: "other-account", message: `The statement is for the account ending ${input.last4}, which is another account here. Upload it to that one.` });
    else blocks.push({ code: "last4", message: `The statement is for an account ending ${input.last4}, not ${account.mask ?? "(none)"}. Confirm only if the card or account number was replaced.`, override: "last4" });
  }
  if (account.connected && !account.lastSyncDay) blocks.push({ code: "not-synced", message: "This account is connected to the bank and has not synced yet. Sync it first, so the app knows where the bank's history starts." });
  if (input.imported.some((p) => p.from <= periodEnd && p.to >= periodStart)) blocks.push({ code: "period", message: "A statement covering some of these days has already been imported for this account." });
  if (lockedMonths.length) blocks.push({ code: "locked", message: `Rows would land in locked months (${lockedMonths.map((m) => `${m.month}: ${m.rows}`).join(", ")}). A locked report does not change, so this statement can't be imported.` });
  if (unexplained) blocks.push({ code: "differences", message: `${unexplained} transaction${unexplained === 1 ? "" : "s"} in the overlap with the bank connection ${unexplained === 1 ? "is" : "are"} on one side only. Look through them; to import anyway, type IMPORT.`, override: "differences" });

  return { fates, newRows, overlap, conflicts, lockedMonths, coverage, blocks };
}

export type Confirmations = { last4?: boolean; differences?: string };
export const CONFIRM_WORD = "IMPORT";

/** The blocks that still stand after what the person confirmed. */
export function standingBlocks(plan: Plan, confirmed: Confirmations): Block[] {
  return plan.blocks.filter((b) => !(b.override === "last4" && confirmed.last4) && !(b.override === "differences" && confirmed.differences?.trim() === CONFIRM_WORD));
}
