import type { Metadata } from "next";
import Link from "next/link";
import { Notice, PendingNotice } from "@/components/review/txn-card";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { currentMonth, monthsStarted, pickYear, yearList } from "@/lib/dates";
import { monthLabel } from "@/lib/format";
import { hasPos } from "@/lib/clover/credentials";
import { classificationIsReady } from "@/lib/review/gate";
import { earliestMonth } from "@/lib/report/history";
import { variantOf, wording } from "@/lib/report/variant";
import { setSalesTaxInRevenueAction } from "./actions";

export const metadata: Metadata = { title: "Reports" };

type Params = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

export default async function ReportsPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Params }) {
  const { business, scope } = await requireTenant((await params).slug, "VIEWER");
  const here = tenantPath(business.slug, "/reports");
  const sp = await searchParams;
  if (!(await classificationIsReady(scope.db, business.id))) {
    return (
      <>
        <h1>Reports</h1>
        <PendingNotice />
      </>
    );
  }
  const cur = currentMonth(new Date(), business.timezone);
  const personal = business.type === "PERSONAL";
  const w = wording(variantOf(business));
  const pos = business.incomeSource === "POS" && (await hasPos(scope.db, business));
  const years = yearList(await earliestMonth(scope.db, business), cur);
  const year = pickYear(one(sp.year), years);
  const months = monthsStarted(year, cur);
  const snaps = new Map((await scope.db.monthSnapshot.findMany({ where: { businessId: business.id, month: { in: months } }, select: { month: true, status: true } })).map((s) => [s.month, s.status]));

  return (
    <>
      <h1>Reports</h1>
      <Notice notice={one(sp.notice)} error={one(sp.error)} />
      <p className="muted">{personal ? `${w.title}, month by month.` : "The profit and loss as your accountant lays it out. Months that aren\u2019t locked are drafts and can still change."}</p>

      {years.length > 1 ? (
        <form method="get" className="row" role="search">
          <label htmlFor="y" className="small muted">Year</label>
          <select id="y" name="year" className="input yr-select" defaultValue={year}>
            {years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
          <button type="submit" className="btn btn-secondary btn-sm">Show</button>
        </form>
      ) : null}

      <Link href={`${here}/year?year=${year}`} className="card year-link">
        <span className="txn-main">
          <span className="txn-merchant">{year === cur.slice(0, 4) ? `${year} year to date` : `${year}, full year`}</span>
          <span className="small muted">Every month side by side and a trend chart{personal ? "" : ", with ratios"}</span>
        </span>
        <span className="btn btn-secondary btn-sm">Open</span>
      </Link>

      {personal ? null : <Link href={`${here}/file-past`} className="card year-link">
        <span className="txn-main">
          <span className="txn-merchant">Lock &amp; file past months</span>
          <span className="small muted">One time: lock a range of past months and write them to the workbook, with no email</span>
        </span>
        <span className="btn btn-secondary btn-sm">Open</span>
      </Link>}

      <ul className="txn-list">
        {months.map((m) => {
          const locked = snaps.get(m) === "LOCKED";
          return (
            <li key={m}>
              <Link href={`${here}/${m}`} className="txn-row">
                <span className="txn-main">
                  <span className="txn-merchant">{monthLabel(m, true)}</span>
                  <span className="small muted">{m === cur ? "This month so far" : locked ? "Final" : personal ? "Full month" : "Draft"}</span>
                </span>
                {personal ? null : <span className={`badge ${locked ? "badge-ok" : "badge-neutral"}`}>{locked ? "Locked" : "Draft"}</span>}
              </Link>
            </li>
          );
        })}
      </ul>

      {pos ? (
        <section className="card" aria-labelledby="tax-h">
          <div className="card-title">
            <h2 id="tax-h">Sales tax in revenue</h2>
            <span className={`badge ${business.salesTaxInRevenue ? "badge-warn" : "badge-neutral"}`}>{business.salesTaxInRevenue ? "On" : "Off"}</span>
          </div>
          <p className="small muted">
            {business.salesTaxInRevenue
              ? "Total Sales includes the sales tax collected, and Sales Tax is an expense line equal to the tax collected."
              : "Total Sales leaves sales tax out, and Sales Tax stays below the line. The cash notes show tax collected versus paid."}{" "}
            Net Income is the same either way. Locked months don&rsquo;t change.
          </p>
          <form action={setSalesTaxInRevenueAction.bind(null, business.slug)}>
            <input type="hidden" name="returnTo" value={year === cur.slice(0, 4) ? here : `${here}?year=${year}`} />
            <input type="hidden" name="value" value={business.salesTaxInRevenue ? "0" : "1"} />
            <button type="submit" className="btn btn-secondary">{business.salesTaxInRevenue ? "Leave tax out of revenue" : "Include tax in revenue"}</button>
          </form>
        </section>
      ) : null}
    </>
  );
}
