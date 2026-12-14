import Link from "next/link";
import type { ConnectorDb } from "@/lib/clover/credentials";
import { bankNeedsAttention, checkClover, hasSales, type BankCardState, type BankSummary, type ReviewCardData } from "@/lib/dashboard";
import { LOCAL_SALES_TAX_RATE_LABEL, formatDateTime, monthLabel, percent } from "@/lib/format";
import { formatCents } from "@/lib/money";
import { tenantPath } from "@/lib/paths";
import type { RevenueResult } from "@/lib/revenue";
import type { Report } from "@/lib/report/pnl";
import { wording, type Variant } from "@/lib/report/variant";

export function CloverCardSkeleton() {
  return (
    <section className="card" aria-busy="true" aria-label="Clover, checking connection">
      <div className="skeleton" style={{ width: "40%", height: 20 }} />
      <div className="skeleton" style={{ width: "70%" }} />
      <div className="skeleton" style={{ width: "55%" }} />
    </section>
  );
}

/** Streams in after the page: it makes a live call to Clover. */
export async function CloverCard({ db, tenant, lastSyncedAt, timezone }: { db: ConnectorDb; tenant: { id: string }; lastSyncedAt: Date | null; timezone: string }) {
  const clover = await checkClover(db, tenant);
  return (
    <section className="card" aria-labelledby="clover-h">
      <div className="card-title">
        <h2 id="clover-h">Clover</h2>
        <span className={`badge ${clover.ok ? "badge-ok" : "badge-bad"}`}>{clover.ok ? "Connected" : "Problem"}</span>
      </div>
      {clover.ok ? <p>{clover.name}</p> : <p className="alert alert-bad" role="alert">{clover.message}</p>}
      <p className="small muted">{lastSyncedAt ? `Last synced ${formatDateTime(lastSyncedAt, timezone)}` : "Not synced yet. Tap Sync now below."}</p>
    </section>
  );
}

export function BankCard({ slug, bank, timezone }: { slug: string; bank: BankCardState; timezone: string }) {
  const banks = bank.kind === "banks" ? bank.banks : [];
  const attention = banks.filter(bankNeedsAttention).length;
  return (
    <section className="card" aria-labelledby="bank-h">
      <div className="card-title">
        <h2 id="bank-h">{banks.length > 1 ? "Banks" : "Bank"}</h2>
        {banks.length === 0 ? (
          <span className="badge badge-neutral">Not connected</span>
        ) : attention === 0 ? (
          <span className="badge badge-ok">{banks.length > 1 ? `${banks.length} connected` : "Connected"}</span>
        ) : (
          <span className="badge badge-warn">{banks.length > 1 ? `${attention} of ${banks.length} need attention` : "Needs attention"}</span>
        )}
      </div>

      {bank.kind === "none" ? (
        <>
          <p>Connect a bank on My banks, then assign its accounts to this business, so expenses can be pulled in automatically.</p>
          <Link href="/banks" className="btn btn-primary">Connect your bank</Link>
        </>
      ) : null}

      {bank.kind === "config_error" ? <p className="alert alert-bad" role="alert">{bank.message}</p> : null}

      {bank.kind === "banks" ? (
        <>
          <ul className="list">
            {bank.banks.map((b) => (
              <li key={b.itemId}>
                <div className="grow stack">
                  <BankLine slug={slug} bank={b} timezone={timezone} />
                </div>
              </li>
            ))}
          </ul>
          <p className="small"><Link href={tenantPath(slug, "/connections")}>{banks.length > 1 ? "Manage banks" : "Manage or add a bank"}</Link></p>
        </>
      ) : null}
    </section>
  );
}

/** Reconnecting is the bank login's owner's: the one who signs in at the bank. They do it on My banks. */
function Reconnect({ bank }: { bank: Extract<BankSummary, { kind: "connected" }> }) {
  return (
    <p className="small">
      {bank.ownerName ? `${bank.ownerName} signs in at this bank, so they` : "Whoever signs in at this bank"} can reconnect it on <Link href="/banks">My banks</Link>.
    </p>
  );
}

function BankLine({ slug, bank, timezone }: { slug: string; bank: BankSummary; timezone: string }) {
  const name = bank.institution ?? "Your bank";
  if (bank.kind === "unusable") {
    return (
      <div className="alert alert-bad" role="alert">
        <strong>{name} can&rsquo;t be used here</strong>
        <p>{bank.message}</p>
      </div>
    );
  }
  return (
    <>
      <div>
        <p>{name}</p>
        <p className="small muted">{bank.lastSyncAt ? `Last synced ${formatDateTime(bank.lastSyncAt, timezone)}` : "Not synced yet. Tap Sync now below."}</p>
      </div>
      {bank.status === "LOGIN_REQUIRED" ? (
        <div className="alert alert-warn" role="alert">
          <strong>{name} needs you to sign in again</strong>
          <p>New transactions from this bank are paused until it is reconnected. It takes about a minute.</p>
          <Reconnect bank={bank} />
        </div>
      ) : null}
      {bank.status === "PENDING_EXPIRATION" ? (
        <div className="alert alert-warn" role="status">
          <strong>{name}&rsquo;s permission expires soon</strong>
          <p>Reconnect now so syncing doesn&rsquo;t stop.</p>
          <Reconnect bank={bank} />
        </div>
      ) : null}
      {bank.status === "ERROR" ? (
        <p className="alert alert-bad" role="alert">
          There&rsquo;s a problem on {name}&rsquo;s side{bank.errorCode ? ` (${bank.errorCode})` : ""}. It usually clears up on its own.{" "}
          <Link href={tenantPath(slug, "/connections")}>Details</Link>
        </p>
      ) : null}
    </>
  );
}

export function RevenueCard({ title, subtitle, revenue }: { title: string; subtitle: string; revenue: RevenueResult }) {
  return (
    <section className="card" aria-labelledby={`rev-${revenue.month}`}>
      <div>
        <h2 id={`rev-${revenue.month}`}>{title}</h2>
        <p className="small muted">{subtitle}</p>
      </div>
      {hasSales(revenue) ? (
        <>
          <dl className="kv">
            <div className="kv-main"><dt>Net sales</dt><dd>{formatCents(revenue.netSales.total)}</dd></div>
            <div><dt>Card</dt><dd>{formatCents(revenue.netSales.card)}</dd></div>
            <div><dt>Cash</dt><dd>{formatCents(revenue.netSales.cash)}</dd></div>
            <div><dt>Refunds</dt><dd>{formatCents(revenue.refunds.total)}</dd></div>
          </dl>
          <p className="small muted">Net sales are sales minus refunds, before sales tax and tips.</p>
        </>
      ) : (
        <p className="muted">No sales synced for {monthLabel(revenue.month)} yet. Tap Sync now below.</p>
      )}
    </section>
  );
}

/** Plain-language tax note for the owner. Shown when either month's effective rate looks too high. */
export function TaxNote({ months, expectedRateBps }: { months: RevenueResult[]; expectedRateBps: number | null }) {
  const expected = expectedRateBps === null ? LOCAL_SALES_TAX_RATE_LABEL : `${expectedRateBps / 100}%`;
  const flagged = months.filter((m) => m.warnings.some((w) => w.code === "HIGH_EFFECTIVE_TAX_RATE") && m.effectiveTaxRate !== null);
  if (!flagged.length) return null;
  return (
    <section className="alert alert-warn" role="status" aria-label="Sales tax check">
      <strong>Sales tax looks high</strong>
      {flagged.map((m) => (
        <p key={m.month}>
          {flagged.length > 1 ? `${monthLabel(m.month)}: ` : ""}Sales tax collected is {percent(m.effectiveTaxRate!)} of sales; the expected rate is {expected}.
        </p>
      ))}
      <p>Ask your accountant to review your Clover tax settings.</p>
    </section>
  );
}

export function ReportsCard({ base, month, variant }: { base: string; month: string; variant: Variant }) {
  const personal = variant.layout === "PERSONAL";
  return (
    <section className="card" aria-labelledby="reports-h">
      <div className="card-title">
        <h2 id="reports-h">{wording(variant).title}</h2>
        {personal ? null : <span className="badge badge-neutral">Draft</span>}
      </div>
      <p className="muted">{personal ? "" : "The report as your accountant lays it out, "}{personal ? "For " : "for "}{monthLabel(month, true)} so far.</p>
      <div className="row">
        <Link href={`${base}/reports/${month}`} className="btn btn-secondary">{personal ? "Open this month" : "Open draft"}</Link>
        <Link href={`${base}/reports/year`} className="btn btn-ghost">Year to date</Link>
        <Link href={`${base}/reports`} className="btn btn-ghost">All months</Link>
      </div>
    </section>
  );
}

export function ReviewCard({ base, data }: { base: string; data: ReviewCardData }) {
  if (data.kind === "pending") {
    return (
      <section className="card" aria-labelledby="review-h">
        <div className="card-title">
          <h2 id="review-h">To review</h2>
          <span className="badge badge-neutral">Not ready</span>
        </div>
        <p className="muted">Transactions haven&rsquo;t been categorized yet.</p>
      </section>
    );
  }
  const backlog = data.yearCount - data.monthCount;
  return (
    <section className="card" aria-labelledby="review-h">
      <div className="card-title">
        <h2 id="review-h">To review</h2>
        <span className={`badge ${data.yearCount === 0 ? "badge-ok" : "badge-warn"}`}>{data.yearCount === 0 ? "All clear" : `${data.yearCount} in ${data.year}`}</span>
      </div>
      <dl className="kv">
        <div className="kv-main"><dt>{monthLabel(data.month, true)}</dt><dd>{data.monthCount} <span className="small muted">({formatCents(data.monthCents)})</span></dd></div>
        <div><dt>Earlier in {data.year}</dt><dd>{backlog}</dd></div>
      </dl>
      <Link href={`${base}/review?month=${data.month}`} className="btn btn-primary">{data.yearCount === 0 ? "Open review" : "Start reviewing"}</Link>
    </section>
  );
}

export function SummaryCard({ title, report }: { title: string; report: Report }) {
  const w = wording(report);
  return (
    <section className="card" aria-labelledby={`sum-${report.label}`}>
      <h2 id={`sum-${report.label}`}>{title}</h2>
      <dl className="kv">
        {w.hasIncome ? <div><dt>{w.gross}</dt><dd>{formatCents(report.revenue.grossRevenueCents)}</dd></div> : null}
        <div className={w.hasIncome ? undefined : "kv-main"}><dt>{w.totalExpenses}</dt><dd>{formatCents(report.expenses.totalCents)}</dd></div>
        {w.hasIncome ? <div className="kv-main"><dt>{w.net}</dt><dd>{formatCents(report.netIncomeCents)}</dd></div> : null}
      </dl>
    </section>
  );
}
