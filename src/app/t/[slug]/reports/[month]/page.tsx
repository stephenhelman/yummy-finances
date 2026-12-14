import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CoverageWarning } from "@/components/coverage-warning";
import { Notice, PendingNotice } from "@/components/review/txn-card";
import { ReportView, ReportWarnings } from "@/components/report-view";
import { tenantPath } from "@/lib/paths";
import { SHOP_SLUG } from "@/lib/tenant";
import { requireTenant } from "@/lib/system/request-tenant";
import { monthLabel } from "@/lib/format";
import { classificationIsReady } from "@/lib/review/gate";
import { lockEligibility } from "@/lib/report/close";
import { loadReport } from "@/lib/report/load";
import { formatDateTime } from "@/lib/format";
import { variantOf, wording } from "@/lib/report/variant";
import { loadGaps } from "@/lib/statements/coverage-load";
import { resendAction, sendTestAction } from "../close-actions";

export const metadata: Metadata = { title: "Report" };

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

export default async function ReportMonthPage({ params, searchParams }: { params: Promise<{ slug: string; month: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { slug, month } = await params;
  const { business, scope } = await requireTenant(slug, "VIEWER");
  const reports = tenantPath(business.slug, "/reports");
  const sp = await searchParams;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) notFound();
  if (!(await classificationIsReady(scope.db, business.id))) {
    return (
      <>
        <h1>{monthLabel(month, true)}</h1>
        <PendingNotice />
      </>
    );
  }
  const { report, source, status, lockedAt, emailSentAt, filedAt } = await loadReport(scope.db, business, month);
  const gaps = await loadGaps(scope.db, business, [month]);
  const elig = lockEligibility(month, new Date(), business.timezone);
  const personal = business.type === "PERSONAL"; // in the app and as CSV only: nothing is locked or sent
  // every business but the shop writes to a workbook of its own, and nothing can be sent until it has a name
  const noWorkbook = !business.workbookName && business.slug !== SHOP_SLUG;

  return (
    <>
      <p className="small"><Link href={`${reports}?year=${month.slice(0, 4)}`}>All reports</Link></p>
      <div className="row-between">
        <h1>{monthLabel(month, true)}</h1>
        {personal ? null : <span className={`badge ${status === "LOCKED" ? "badge-ok" : "badge-warn"}`}>{status === "LOCKED" ? "Locked" : "Draft"}</span>}
      </div>
      <p className="small muted">{wording(variantOf(business)).title}</p>
      <Notice notice={one(sp.notice)} error={one(sp.error)} />
      {status === "DRAFT" && !personal ? <p className="alert alert-warn" role="status"><strong>Draft, not final</strong>Numbers can still change until the month is locked.</p> : null}
      {status === "LOCKED" ? (
        <p className={`alert ${emailSentAt || filedAt ? "alert-ok" : "alert-warn"}`} role="status">
          <strong>{emailSentAt ? "Locked and sent" : filedAt ? "Locked and filed (no email sent)" : "Locked, but not sent"}</strong>
          {lockedAt ? `Locked ${formatDateTime(lockedAt, business.timezone)}. ` : ""}
          {emailSentAt ? `Last sent ${formatDateTime(emailSentAt, business.timezone)}.` : filedAt ? `Written to the workbook ${formatDateTime(filedAt, business.timezone)}. Re-send emails it.` : "Sending hasn't succeeded yet: use Re-send."}
        </p>
      ) : null}

      {noWorkbook && !personal ? (
        <p className="small muted">To lock or send reports, set a workbook name in <Link href={tenantPath(business.slug, "/settings")}>Settings</Link>.</p>
      ) : null}

      {personal || noWorkbook ? null : <section className="card" aria-labelledby="send-h">
        <h2 id="send-h">Send</h2>
        <div className="row">
          {status === "LOCKED" ? (
            <form action={resendAction.bind(null, business.slug)}>
              <input type="hidden" name="month" value={month} />
              <button type="submit" className="btn btn-primary">Re-send</button>
            </form>
          ) : elig.ok ? (
            <Link href={`${reports}/${month}/lock`} className="btn btn-primary">Lock &amp; send…</Link>
          ) : (
            <button type="button" className="btn btn-primary" disabled>Lock &amp; send…</button>
          )}
          <form action={sendTestAction.bind(null, business.slug)}>
            <input type="hidden" name="month" value={month} />
            <button type="submit" className="btn btn-secondary">Send test report</button>
          </form>
        </div>
        {status === "DRAFT" && !elig.ok ? <p className="small muted">{elig.reason}</p> : null}
        <p className="small muted">A test report goes only to you, into a separate &ldquo;{business.workbookName ?? "Yummy Finances"} TEST&rdquo; workbook, and is marked TEST everywhere. It locks nothing.</p>
      </section>}
      {status === "LOCKED" && source === "live" ? <p className="alert alert-warn" role="status"><strong>Locked in an older layout</strong>Showing today&rsquo;s numbers in the new layout. The locked snapshot is unchanged.</p> : null}
      {report.salesTaxInRevenue ? <p className="small muted">Sales tax is included in revenue (and shown as an expense).</p> : null}
      <CoverageWarning gaps={gaps} />
      <ReportWarnings warnings={report.warnings} />
      <ReportView report={report} />
    </>
  );
}
