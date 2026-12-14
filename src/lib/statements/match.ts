// Pairing statement lines with bank-connection (Plaid) rows: same amount to the cent, at most five days apart, one to one.
// When Plaid says when a row was authorized, that is compared with the day the statement says the purchase was made (else
// its date); otherwise the two posting dates are compared. Pure.

export const MATCH_DAYS = 5;

export type Matchable = { id: string; date: string; amountCents: number; txnDate?: string | null };
export type PlaidSide = { id: string; date: string; amountCents: number; authorizedDate: string | null };

export const dayNumber = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const gapDays = (line: Matchable, row: PlaidSide) => Math.abs(row.authorizedDate ? dayNumber(line.txnDate ?? line.date) - dayNumber(row.authorizedDate) : dayNumber(line.date) - dayNumber(row.date));

/** statement line id -> Plaid row id. The closest dates are paired first; `prefer` breaks a tie. */
export function matchRows(
  lines: readonly Matchable[],
  plaid: readonly PlaidSide[],
  { prefer = () => 0, allow = () => true }: { prefer?: (lineId: string, rowId: string) => number; allow?: (lineId: string, rowId: string) => boolean } = {},
): Map<string, string> {
  const byAmount = new Map<number, PlaidSide[]>();
  for (const row of plaid) (byAmount.get(row.amountCents) ?? byAmount.set(row.amountCents, []).get(row.amountCents)!).push(row);

  const candidates: { line: string; row: string; gap: number; score: number }[] = [];
  for (const line of lines) {
    for (const row of byAmount.get(line.amountCents) ?? []) {
      const gap = gapDays(line, row);
      if (gap <= MATCH_DAYS && allow(line.id, row.id)) candidates.push({ line: line.id, row: row.id, gap, score: prefer(line.id, row.id) });
    }
  }
  candidates.sort((a, b) => a.gap - b.gap || b.score - a.score || a.line.localeCompare(b.line) || a.row.localeCompare(b.row));

  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const c of candidates) {
    if (out.has(c.line) || used.has(c.row)) continue;
    out.set(c.line, c.row);
    used.add(c.row);
  }
  return out;
}
