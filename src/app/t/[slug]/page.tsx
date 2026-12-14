import type { Metadata } from "next";
import { Suspense } from "react";
import { BankCard, CloverCard, CloverCardSkeleton, ReportsCard, RevenueCard, ReviewCard, SummaryCard, TaxNote } from "@/components/dashboard-cards";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { hasPos } from "@/lib/clover/credentials";
import { variantOf } from "@/lib/report/variant";
import { loadDashboard, loadMonthSummaries, loadReviewCard } from "@/lib/dashboard";
import { dayOfMonth, monthLabel } from "@/lib/format";
import { getLastCloverSyncAt } from "@/lib/sync-now";
import { SyncNowButton } from "./connections/sync-now-button";

export const metadata: Metadata = { title: "Dashboard" };

export default async function Dashboard({ params }: { params: Promise<{ slug: string }> }) {
  const { business, scope } = await requireTenant((await params).slug, "VIEWER");
  const base = tenantPath(business.slug);
  const now = new Date();
  const [d, cloverSyncedAt, connected] = await Promise.all([loadDashboard(scope, business, now), getLastCloverSyncAt(scope.db, business.id), hasPos(scope.db, business)]);
  const pos = business.incomeSource === "POS" && connected;
  const review = await loadReviewCard(scope, business, d.currentMonth);
  // no POS sales to show: the month's totals as the report has them
  const summaries = business.incomeSource === "POS" ? null : await loadMonthSummaries(scope, business, [d.currentMonth, d.previousMonth]);

  const today = dayOfMonth(now, business.timezone);
  const curName = monthLabel(d.currentMonth);

  return (
    <>
      <h1>Dashboard</h1>

      <div className="grid-2">
        {pos ? (
          <Suspense fallback={<CloverCardSkeleton />}>
            <CloverCard db={scope.db} tenant={business} lastSyncedAt={cloverSyncedAt} timezone={business.timezone} />
          </Suspense>
        ) : null}
        <BankCard slug={business.slug} bank={d.bank} timezone={business.timezone} />
      </div>

      <ReviewCard base={base} data={review} />
      <ReportsCard base={base} month={d.currentMonth} variant={variantOf(business)} />

      {summaries ? (
        <div className="grid-2">
          <SummaryCard title={`${curName} so far`} report={summaries[0]} />
          <SummaryCard title={monthLabel(d.previousMonth, true)} report={summaries[1]} />
        </div>
      ) : null}

      {pos ? (
        <>
          <TaxNote months={[d.current, d.previous]} expectedRateBps={business.salesTaxExpectedRateBps} />

          <div className="grid-2">
            <RevenueCard title={`${curName} so far`} subtitle={`${curName} 1 to ${today}`} revenue={d.current} />
            <RevenueCard title={monthLabel(d.previousMonth, true)} subtitle="Full month" revenue={d.previous} />
          </div>
        </>
      ) : null}

      <section className="card" aria-labelledby="sync-h">
        <h2 id="sync-h">Sync now</h2>
        <p className="small muted">{pos ? "Pulls the latest bank transactions and Clover sales." : "Pulls the latest bank transactions."}</p>
        <SyncNowButton slug={business.slug} last={d.lastSync} />
      </section>
    </>
  );
}
