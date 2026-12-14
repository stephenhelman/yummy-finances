import type { Metadata } from "next";
import Link from "next/link";
import { ClassifyForm } from "@/components/review/classify-form";
import { LockedNote, Notice, PendingNotice, TxnDetails } from "@/components/review/txn-card";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { currentMonth } from "@/lib/dates";
import { monthLabel } from "@/lib/format";
import { classificationIsReady } from "@/lib/review/gate";
import { choosable, prismaClassifyStore } from "@/lib/review/prisma-store";
import { loadCategories, loadTxnViews } from "@/lib/review/queries";
import { describeUndo } from "@/lib/review/service";
import { monthCounts, pickNext, reviewMonth, reviewQueue, reviewYear } from "@/lib/review/view";
import { formatCents } from "@/lib/money";
import { undoAction } from "./actions";

export const metadata: Metadata = { title: "Review" };

type Params = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function ReviewPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Params }) {
  const { business, scope, member: { actor } } = await requireTenant((await params).slug, "VIEWER");
  const undoLastOne = undoAction.bind(null, business.slug);
  const sp = await searchParams;

  if (!(await classificationIsReady(scope.db, business.id))) {
    return (
      <>
        <h1>Review</h1>
        <PendingNotice />
      </>
    );
  }

  const [all, every] = await Promise.all([loadTxnViews(scope.db, business.id, { reviewOnly: true }), loadCategories(scope.db, business.id)]);
  const categories = choosable(every, business.incomeSource);
  const cur = currentMonth(new Date(), business.timezone);
  const { year, years, queue } = reviewYear(reviewQueue(all), { year: one(sp.year), month: one(sp.month) }, cur);
  const counts = monthCounts(queue);
  const month = reviewMonth(counts, one(sp.month), year === cur.slice(0, 4) ? cur : `${year}-12`);
  const items = queue.filter((t) => t.month === month);
  const txn = pickNext(items, one(sp.after));
  const undo = await describeUndo(prismaClassifyStore(scope.db, business.id, actor));
  const here = tenantPath(business.slug, `/review?month=${month}`);
  const otherMonth = counts.find((c) => c.month !== month);
  const chips = counts.some((c) => c.month === month) ? counts : [{ month, count: 0, cents: 0 }, ...counts];
  const otherYear = years.find((y) => y.year !== year && y.count > 0);

  return (
    <>
      <h1>Review</h1>
      <Notice notice={one(sp.notice)} error={one(sp.error)} />

      {years.length > 1 ? (
        <nav className="chips" aria-label="Year">
          {years.map((y) => (
            <Link key={y.year} href={tenantPath(business.slug, `/review?year=${y.year}`)} className="chip-link" aria-current={y.year === year ? "page" : undefined}>
              {y.year} <span className="num">{y.count}</span>
            </Link>
          ))}
        </nav>
      ) : null}

      {chips.length ? (
        <nav className="chips" aria-label="Month">
          {chips.map((c) => (
            <Link key={c.month} href={tenantPath(business.slug, `/review?month=${c.month}`)} className="chip-link" aria-current={c.month === month ? "page" : undefined}>
              {monthLabel(c.month)} <span className="num">{c.count}</span>
            </Link>
          ))}
        </nav>
      ) : null}

      {txn ? (
        <>
          <p className="muted" aria-live="polite">
            <strong className="num">{items.length}</strong> left in {monthLabel(month, true)}
          </p>
          <section className="card" aria-label="Transaction to review">
            <TxnDetails txn={txn} />
            {txn.locked ? <LockedNote /> : <ClassifyForm slug={business.slug} txn={txn} categories={categories} returnTo={here} />}
          </section>
          <div className="row-between">
            {items.length > 1 ? (
              <Link href={`${here}&after=${txn.id}`} className="btn btn-ghost">Skip for now</Link>
            ) : (
              <span />
            )}
            {undo ? (
              <form action={undoLastOne}>
                <input type="hidden" name="returnTo" value={here} />
                <button type="submit" className="btn btn-ghost" title={undo.label}>Undo last</button>
              </form>
            ) : null}
          </div>
          {undo ? <p className="small muted">Last: {undo.label}</p> : null}
        </>
      ) : (
        <section className="card">
          <h2>All caught up for {monthLabel(month, true)}</h2>
          <p className="muted">Nothing left to review this month.</p>
          {otherMonth ? (
            <p>
              <Link href={tenantPath(business.slug, `/review?month=${otherMonth.month}`)} className="btn btn-primary">
                Go to {monthLabel(otherMonth.month)} ({otherMonth.count} left, {formatCents(otherMonth.cents)})
              </Link>
            </p>
          ) : otherYear ? (
            <p>
              <Link href={tenantPath(business.slug, `/review?year=${otherYear.year}`)} className="btn btn-primary">
                Go to {otherYear.year} ({otherYear.count} left)
              </Link>
            </p>
          ) : null}
          {undo ? (
            <form action={undoLastOne}>
              <input type="hidden" name="returnTo" value={here} />
              <button type="submit" className="btn btn-ghost">Undo last: {undo.label}</button>
            </form>
          ) : null}
        </section>
      )}
    </>
  );
}
