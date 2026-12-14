import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Notice } from "@/components/review/txn-card";
import { monthLabel } from "@/lib/format";
import { formatCents } from "@/lib/money";
import { tenantApiPath, tenantPath } from "@/lib/paths";
import { CONFIRM_WORD, type Plan, type PlanLine } from "@/lib/statements/plan";
import { loadPreview, planDelete } from "@/lib/statements/service";
import { requireTenant } from "@/lib/system/request-tenant";
import { deleteOriginalAction, deleteStatementAction, importStatementAction } from "../actions";

export const metadata: Metadata = { title: "Statement" };
export const maxDuration = 60;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
const day = (d: Date) => d.toISOString().slice(0, 10);
const COVER = { full: "complete", partial: "partial", none: "no data" } as const;

/** Money out is shown as is; money in with a plus. */
const signed = (cents: number) => (cents < 0 ? `+${formatCents(-cents)}` : formatCents(cents));

function Rows({ rows }: { rows: readonly { id: string; date: string; description: string; amountCents: number }[] }) {
  return (
    <ul className="list">
      {rows.map((r) => (
        <li key={r.id}>
          <div className="grow">
            <div>{r.description}</div>
            <div className="small muted">{r.date}</div>
          </div>
          <span className="num">{signed(r.amountCents)}</span>
        </li>
      ))}
    </ul>
  );
}

function Listing({ title, rows }: { title: string; rows: readonly { id: string; date: string; description: string; amountCents: number }[] }) {
  if (!rows.length) return null;
  return (
    <details className="more">
      <summary className="btn btn-secondary btn-block">{title} ({rows.length})</summary>
      <div className="more-body"><Rows rows={rows} /></div>
    </details>
  );
}

function Overlap({ plan }: { plan: Plan }) {
  const o = plan.overlap;
  if (!o) return null;
  return (
    <section className="card stack" aria-labelledby="overlap-h">
      <h2 id="overlap-h">Overlap with the bank connection</h2>
      <p className="small muted">The bank connection already covers {o.from} to {o.to} (and any matching rows just before), so these are compared, not imported.</p>
      <ul className="notes">
        <li>Matched: {o.matched}</li>
        <li>On the statement only: {o.statementOnly.length}</li>
        <li>In the bank connection only: {o.plaidOnly.length}</li>
        <li>Merchant names agree: {o.merchantAgreementPct === null ? "nothing to compare" : `${o.merchantAgreementPct}% of matches`}</li>
      </ul>
      <Listing title="On the statement only" rows={o.statementOnly} />
      <Listing title="In the bank connection only" rows={o.plaidOnly} />
      {plan.conflicts.length ? (
        <details className="more">
          <summary className="btn btn-secondary btn-block">Possible conflicts ({plan.conflicts.length})</summary>
          <ul className="notes more-body">
            {plan.conflicts.map((c) => (
              <li key={c.line.id}>
                {c.why === "date" ? "Same amount, dates further apart" : "Same merchant, different amount"}: statement {c.line.date} {signed(c.line.amountCents)} {c.line.description}; bank {c.row.date} {signed(c.row.amountCents)} {c.row.description}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

export default async function StatementPage({ params, searchParams }: { params: Promise<{ slug: string; id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { slug, id } = await params;
  const { business, scope } = await requireTenant(slug, "ADMIN");
  const found = await loadPreview(scope, business.timezone, id);
  if (!found) notFound();
  const sp = await searchParams;
  const { doc, plan, account, lines, tieOut } = found;
  const list = tenantPath(business.slug, "/statements");
  const removal = await planDelete(scope.db, business.id, doc.id);
  const imported = doc.status === "IMPORTED";

  const asLine = (l: (typeof lines)[number]): PlanLine => ({ id: l.id, lineNo: l.lineNo, date: day(l.date), txnDate: l.txnDate ? day(l.txnDate) : null, amountCents: l.amountCents, description: l.description });
  const fresh = lines.filter((l) => (plan ? plan.fates.get(l.id) === "new" : l.disposition === "IMPORTED")).map(asLine);
  const skipped = lines.filter((l) => !plan && l.disposition === "SKIPPED_OVERLAP").map(asLine);
  const hard = plan?.blocks.filter((b) => !b.override) ?? [];
  const needsLast4 = plan?.blocks.find((b) => b.override === "last4");
  const needsWord = plan?.blocks.find((b) => b.override === "differences");

  return (
    <>
      <p className="small"><Link href={list}>All statements</Link></p>
      <div className="row-between">
        <h1>{day(doc.periodStart)} to {day(doc.periodEnd)}</h1>
        <span className={`badge ${imported ? "badge-ok" : "badge-warn"}`}>{imported ? "Imported" : "Not imported"}</span>
      </div>
      <p className="small muted">{account.label}</p>
      <Notice notice={one(sp.notice)} error={one(sp.error)} />

      <section className="card stack" aria-labelledby="tie-h">
        <h2 id="tie-h">Adds up</h2>
        <ul className="notes">
          <li>Account ending {doc.last4}</li>
          <li>Opening balance {formatCents(doc.openingCents)}, closing balance {formatCents(doc.closingCents)}</li>
          <li>{lines.length} transactions on {doc.pageCount} pages</li>
          <li>{tieOut.ok ? `All ${tieOut.checks.length} checks pass, to the cent.` : "It does NOT add up:"}</li>
          {tieOut.checks.filter((c) => !c.ok).map((c) => <li key={c.name}>{c.name}{c.detail ? `: ${c.detail}` : ""}</li>)}
        </ul>
      </section>

      {plan ? (
        <>
          {account.included ? null : <p className="alert alert-warn" role="status">This account is not marked &ldquo;synced&rdquo; on Connections, so its transactions are left out of reports and Review.</p>}
          {hard.map((b) => <p key={b.code} className="alert alert-bad" role="alert">{b.message}</p>)}

          <section className="card stack" aria-labelledby="new-h">
            <h2 id="new-h">New</h2>
            <p>{plan.newRows.count} transaction{plan.newRows.count === 1 ? "" : "s"} to import: {formatCents(plan.newRows.inCents)} in, {formatCents(plan.newRows.outCents)} out.</p>
            <Listing title="Show them" rows={fresh} />
          </section>

          <Overlap plan={plan} />

          <section className="card stack" aria-labelledby="cover-h">
            <h2 id="cover-h">Months</h2>
            <ul className="notes">
              {plan.coverage.map((c) => <li key={c.month}>{monthLabel(c.month, true)}: {COVER[c.before]}{c.before === c.after ? "" : `, becomes ${COVER[c.after]}`}</li>)}
            </ul>
          </section>

          {hard.length ? null : (
            <form action={importStatementAction.bind(null, business.slug)} className="card stack">
              <input type="hidden" name="documentId" value={doc.id} />
              {needsLast4 ? (
                <label className="row">
                  <input type="checkbox" name="last4" required />
                  <span>{needsLast4.message}</span>
                </label>
              ) : null}
              {needsWord ? (
                <label className="stack">
                  <span className="alert alert-warn">{needsWord.message}</span>
                  <input type="text" name="differences" className="input" autoComplete="off" required pattern={CONFIRM_WORD} placeholder={CONFIRM_WORD} />
                </label>
              ) : null}
              <div><button type="submit" className="btn btn-primary">Import {plan.newRows.count} transaction{plan.newRows.count === 1 ? "" : "s"}</button></div>
            </form>
          )}
        </>
      ) : (
        <section className="card stack" aria-labelledby="done-h">
          <h2 id="done-h">Imported</h2>
          <p>{fresh.length} imported, {skipped.length} skipped because the bank connection covers them.</p>
          <Listing title="Imported" rows={fresh} />
          <Listing title="Skipped" rows={skipped} />
        </section>
      )}

      <section className="card stack" aria-labelledby="file-h">
        <h2 id="file-h">Original file</h2>
        {doc.blobKey ? (
          <>
            <div><a className="btn btn-secondary btn-sm" href={tenantApiPath(business.slug, `/statements/${doc.id}/file`)} download>Download PDF</a></div>
            <form action={deleteOriginalAction.bind(null, business.slug)}>
              <input type="hidden" name="documentId" value={doc.id} />
              <button type="submit" className="btn btn-secondary btn-sm">Delete the original file (keeps the transactions)</button>
            </form>
          </>
        ) : (
          <p className="small muted">The original file has been deleted.</p>
        )}
      </section>

      <section className="card stack" aria-labelledby="delete-h">
        <h2 id="delete-h">{imported ? "Delete this import" : "Discard this preview"}</h2>
        {removal.ok ? (
          <form action={deleteStatementAction.bind(null, business.slug)} className="stack">
            <input type="hidden" name="documentId" value={doc.id} />
            <input type="hidden" name="manual" value={removal.manual} />
            {removal.manual ? <p className="alert alert-warn">{removal.manual} category choice{removal.manual === 1 ? "" : "s"} made by hand will be lost.</p> : null}
            <label className="row">
              <input type="checkbox" name="sure" required />
              <span>{imported ? `Remove the statement, its ${removal.rows} transactions and the file` : "Remove the statement and the file"}</span>
            </label>
            <div><button type="submit" className="btn btn-secondary btn-sm">{imported ? "Delete import" : "Discard"}</button></div>
          </form>
        ) : (
          <p className="small muted">{removal.reason}</p>
        )}
      </section>
    </>
  );
}
