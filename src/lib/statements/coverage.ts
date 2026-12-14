// How much of each month an account's data covers: from its bank connection's first transaction up to its last sync, and the
// periods of imported statements. Pure.
import { addDays } from "@/lib/statements/match";

export type Interval = { from: string; to: string }; // YYYY-MM-DD, both days included
export type Cover = "full" | "partial" | "none";

export function monthDays(month: string): Interval {
  const [y, m] = month.split("-").map(Number);
  return { from: `${month}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
}

export function monthCover(intervals: readonly Interval[], month: string): Cover {
  const { from, to } = monthDays(month);
  const inside = intervals.filter((i) => i.from <= to && i.to >= from).sort((a, b) => a.from.localeCompare(b.from));
  if (!inside.length) return "none";
  let next = from; // the first day not yet covered
  for (const i of inside) {
    if (i.from > next) return "partial";
    if (i.to >= next) next = addDays(i.to, 1);
  }
  return next > to ? "full" : "partial";
}

export type AccountData = {
  /** The bank connection's first transaction and last sync; null for a statement-only account or one with nothing yet. */
  plaidFrom: string | null;
  plaidTo: string | null;
  statements: readonly Interval[];
};

export function intervalsOf(a: AccountData): Interval[] {
  return [...a.statements, ...(a.plaidFrom && a.plaidTo && a.plaidFrom <= a.plaidTo ? [{ from: a.plaidFrom, to: a.plaidTo }] : [])];
}

/** The months that have a gap, with the accounts that have it. The month still running is judged only up to yesterday. */
export function gaps<T extends AccountData>(accounts: readonly T[], months: readonly string[], today: string): { month: string; accounts: { account: T; cover: Exclude<Cover, "full"> }[] }[] {
  const yesterday = addDays(today, -1);
  return months.flatMap((month) => {
    const { from, to } = monthDays(month);
    if (from > yesterday) return [];
    const open = accounts.flatMap((account) => {
      const intervals = intervalsOf(account);
      // the rest of a running month is not missing: it has not happened
      const cover = monthCover(to > yesterday ? [...intervals, { from: today, to }] : intervals, month);
      return cover === "full" ? [] : [{ account, cover }];
    });
    return open.length ? [{ month, accounts: open }] : [];
  });
}
