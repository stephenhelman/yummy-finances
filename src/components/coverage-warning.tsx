import { monthLabel } from "@/lib/format";
import type { MonthGaps } from "@/lib/statements/coverage-load";

/** Months whose accounts are not all covered by the bank connection or an imported statement. */
export function CoverageWarning({ gaps }: { gaps: readonly MonthGaps[] }) {
  if (!gaps.length) return null;
  return (
    <details className="alert alert-warn">
      <summary><strong>{gaps.length === 1 ? `${monthLabel(gaps[0].month, true)} is missing transactions` : `${gaps.length} months are missing transactions`}</strong></summary>
      <ul className="notes">
        {gaps.map((g) => (
          <li key={g.month}>
            {monthLabel(g.month, true)}: {g.accounts.map((a) => `${a.name}: ${a.cover === "none" ? "no data" : "only part of the month"}`).join("; ")}
          </li>
        ))}
      </ul>
    </details>
  );
}
