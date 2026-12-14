import type { Metadata } from "next";
import Link from "next/link";
import { PendingNotice } from "@/components/review/txn-card";
import { CoverageWarning } from "@/components/coverage-warning";
import { TrendChart } from "@/components/trend-chart";
import { YearTableView } from "@/components/year-table";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { hasPos } from "@/lib/clover/credentials";
import { currentMonth, pickYear, yearList } from "@/lib/dates";
import { monthLabel } from "@/lib/format";
import { formatCents } from "@/lib/money";
import { classificationIsReady } from "@/lib/review/gate";
import { earliestMonth } from "@/lib/report/history";
import { loadYear } from "@/lib/report/load-year";
import { wording } from "@/lib/report/variant";
import { loadGaps } from "@/lib/statements/coverage-load";

export const metadata: Metadata = { title: "Year to date" };
export const maxDuration = 120;

type Params = Promise<Record<string, string | string[] | undefined>>;

export default async function YearPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Params }) {
  const { business, scope } = await requireTenant((await params).slug, "VIEWER");
  const reports = tenantPath(business.slug, "/reports");
  const sp = await searchParams;
  const years = yearList(await earliestMonth(scope.db, business), currentMonth(new Date(), business.timezone));
  const year = pickYear(Array.isArray(sp.year) ? sp.year[0] : sp.year, years);

  if (!(await classificationIsReady(scope.db, business.id))) {
    return (
      <>
        <h1>Year to date</h1>
        <PendingNotice />
      </>
    );
  }
  const { table, chart, hasLastYear } = await loadYear(scope.db, business, year);
  const gaps = await loadGaps(scope.db, business, table.columns.map((c) => c.month));
  const personal = business.type === "PERSONAL";
  const pos = business.incomeSource === "POS" && (await hasPos(scope.db, business));
  const w = wording(table);
  const c = table.cash;
  const last = table.columns.at(-1);

  return (
    <>
      <p className="small"><Link href={`${reports}?year=${year}`}>All reports</Link></p>
      <div className="row-between">
        <h1>{year} year to date</h1>
        <a className="btn btn-secondary btn-sm" href={`${reports}/year/csv?year=${year}`} download>Download CSV</a>
      </div>

      <form method="get" className="row" role="search">
        <label htmlFor="y" className="small muted">Year</label>
        <select id="y" name="year" className="input yr-select" defaultValue={year}>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        <button type="submit" className="btn btn-secondary btn-sm">Show</button>
      </form>

      <p className="small muted">{w.title}</p>

      {table.draftMonths.length && !personal ? (
        <p className="alert alert-warn" role="status">
          <strong>{table.draftMonths.length === 1 ? "1 month is a draft" : `${table.draftMonths.length} months are drafts`}</strong>
          Marked &ldquo;draft&rdquo; in the table. Locked months show exactly what was reported.
        </p>
      ) : null}

      <CoverageWarning gaps={gaps} />

      <section className="card" aria-labelledby="trend-h">
        <h2 id="trend-h">Trend</h2>
        <TrendChart labels={chart.labels} series={chart.series} title={`${year} ${chart.series.map((s) => s.label.toLowerCase()).join(", ")} by month`} />
        <p className="small muted">
          {pos ? (hasLastYear ? `The dotted line is ${Number(year) - 1} net sales, from Clover. ` : `No ${Number(year) - 1} Clover sales are stored, so there is no year-over-year line. `) : null}{w.expenses} {w.expenses === "Spending" ? "is" : "are"} not compared with last year yet.
        </p>
      </section>

      <YearTableView table={table} />
      <p className="small muted">Whole dollars. Money out is positive on {w.expenses === "Spending" ? "spending" : "expense"} lines{pos ? "; returns and discounts are negative. Ratios use net sales (after discounts and returns, before tax)" : ""}.{last ? ` Through ${monthLabel(last.month, true)}.` : ""}</p>

      {personal ? null : <section className="card" aria-labelledby="cash-h">
        <h2 id="cash-h">Cash notes, year to date</h2>
        <ul className="notes">
          {pos ? <li>Sales tax: collected {formatCents(c.taxCollectedCents)}, remitted {formatCents(c.taxRemittedCents)} ({c.taxCollectedCents >= c.taxRemittedCents ? "still owed" : "paid ahead"} {formatCents(Math.abs(c.taxCollectedCents - c.taxRemittedCents))}).</li> : null}
          <li>Owner draws {formatCents(c.ownerDrawsCents)}, owner contributions {formatCents(c.ownerContributionsCents)} (net {formatCents(c.ownerDrawsCents - c.ownerContributionsCents)} taken out).</li>
          {pos ? <li>Tips: {formatCents(c.tipsCents)} collected and passed through to staff (not revenue, not an expense).</li> : null}
          {c.loanPaymentsCents ? <li>Loan payments: {formatCents(c.loanPaymentsCents)}. Interest portion is deductible; the accountant needs the loan statement.</li> : null}
          {pos ? <li>Cash: {formatCents(c.cashDepositedCents)} deposited vs {formatCents(c.cashCollectedCents)} cash collected in Clover.</li> : null}
        </ul>
      </section>}

      {table.warnings.length ? (
        <details className="more">
          <summary className="btn btn-secondary btn-block">Warnings ({table.warnings.length})</summary>
          <ul className="notes more-body">
            {table.warnings.map((w, i) => <li key={i}><strong>{monthLabel(w.month)}:</strong> {w.text}</li>)}
          </ul>
        </details>
      ) : null}
    </>
  );
}
