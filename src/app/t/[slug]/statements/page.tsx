import type { Metadata } from "next";
import Link from "next/link";
import { Notice } from "@/components/review/txn-card";
import { tenantApiPath, tenantPath } from "@/lib/paths";
import { listStatements, uploadAccounts } from "@/lib/statements/service";
import { requireTenant } from "@/lib/system/request-tenant";

export const metadata: Metadata = { title: "Statements" };

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

export default async function StatementsPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { business, scope } = await requireTenant((await params).slug, "ADMIN");
  const sp = await searchParams;
  const [accounts, statements] = await Promise.all([uploadAccounts(scope), listStatements(scope)]);
  const here = tenantPath(business.slug, "/statements");

  return (
    <>
      <h1>Statements</h1>
      <Notice notice={one(sp.notice)} error={one(sp.error)} />

      <section className="card stack" aria-labelledby="upload-h">
        <h2 id="upload-h">Upload a statement</h2>
        <p className="small muted">A Bank of America checking or savings statement, or a Chase credit card statement, as the PDF from the bank&rsquo;s site (not a scan). Up to 4 MB and 60 pages. You see what would happen before anything is imported.</p>
        {accounts.length ? (
          <form action={tenantApiPath(business.slug, "/statements")} method="post" encType="multipart/form-data" className="stack">
            <label className="stack">
              <span className="small muted">Account</span>
              <select name="accountId" className="input" required defaultValue="">
                <option value="" disabled>Choose an account</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </select>
            </label>
            <label className="stack">
              <span className="small muted">PDF file</span>
              <input type="file" name="file" accept="application/pdf,.pdf" required />
            </label>
            <div><button type="submit" className="btn btn-primary">Upload and preview</button></div>
          </form>
        ) : (
          <p className="alert alert-warn">No bank account is assigned to this business yet. Assign one, or add a statement-only one, on <Link href="/banks">My banks</Link>.</p>
        )}
      </section>

      {statements.length ? (
        <ul className="txn-list">
          {statements.map((s) => (
            <li key={s.id}>
              <Link href={`${here}/${s.id}`} className="txn-row">
                <span className="txn-main">
                  <span className="txn-merchant">{s.periodStart} to {s.periodEnd}</span>
                  <span className="small muted">{s.account} · {s.lines} lines{s.hasOriginal ? "" : " · original deleted"}</span>
                </span>
                <span className={`badge ${s.status === "IMPORTED" ? "badge-ok" : "badge-warn"}`}>{s.status === "IMPORTED" ? "Imported" : "Not imported"}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
