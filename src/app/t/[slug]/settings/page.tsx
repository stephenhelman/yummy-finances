import type { Metadata } from "next";
import { Notice } from "@/components/review/txn-card";
import { requireTenant } from "@/lib/system/request-tenant";
import { ROLES } from "@/lib/system/tenant-members";
import { INCOME_LABELS, incomeChoices } from "@/lib/tenants/input";
import { memberAction, saveSettingsAction } from "./actions";
import { CloverForm } from "./clover-form";

export const metadata: Metadata = { title: "Settings" };

type Params = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
const ROLE_LABEL = { OWNER: "Owner", ADMIN: "Admin", VIEWER: "Viewer" } as const;
const percent = (bps: number | null) => (bps === null ? "" : String(bps / 100));

export default async function SettingsPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Params }) {
  const { business, scope, member } = await requireTenant((await params).slug, "ADMIN");
  const sp = await searchParams;
  const save = saveSettingsAction.bind(null, business.slug);
  const change = memberAction.bind(null, business.slug);
  const pos = business.incomeSource === "POS";
  const [locked, members, connector] = await Promise.all([
    scope.settings.hasLockedMonth(),
    scope.members.list(),
    // never the credentials
    pos ? scope.db.connector.findFirst({ where: { businessId: business.id, type: "CLOVER" }, select: { externalId: true } }) : null,
  ]);
  const owner = member.role === "OWNER";
  const roles = owner ? ROLES : ROLES.filter((r) => r !== "OWNER");

  return (
    <>
      <h1>Settings</h1>
      <Notice notice={one(sp.notice)} error={one(sp.error)} />

      <section className="card" aria-labelledby="general-h">
        <h2 id="general-h">General</h2>
        <form action={save} className="stack">
          <input type="hidden" name="section" value="general" />
          <div className="field"><label htmlFor="name">Name</label><input id="name" name="name" className="input" defaultValue={business.name} required maxLength={80} /></div>
          <div className="field">
            <label htmlFor="incomeSource">Where does income come from?</label>
            <select id="incomeSource" name="incomeSource" className="input" defaultValue={business.incomeSource}>
              {incomeChoices(business.type).map((s) => <option key={s} value={s}>{INCOME_LABELS[s]}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="timezone">Timezone</label>
            <select id="timezone" name="timezone" className="input" defaultValue={business.timezone} disabled={locked}>
              {[...new Set([business.timezone, ...Intl.supportedValuesOf("timeZone")])].map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
            {locked ? <p className="small muted">A month is already locked, so the timezone can&rsquo;t be changed.</p> : null}
          </div>
          <button type="submit" className="btn btn-primary">Save</button>
        </form>
      </section>

      <section className="card" aria-labelledby="reports-h">
        <h2 id="reports-h">Sending reports</h2>
        {business.type === "PERSONAL" ? (
          <p className="muted">Recipients, a report workbook and automatic sending are not available for a personal account. Its reports are in the app, and as CSV.</p>
        ) : (
          <form action={save} className="stack">
            <input type="hidden" name="section" value="reports" />
            <div className="field">
              <label htmlFor="recipients">Recipients</label>
              <textarea id="recipients" name="recipients" className="input textarea" rows={3} defaultValue={business.reportRecipients.join("\n")} />
              <p className="small muted">One email address per line. A locked month&rsquo;s report goes to these.</p>
            </div>
            <div className="field">
              <label htmlFor="workbookName">Workbook name</label>
              <input id="workbookName" name="workbookName" className="input" defaultValue={business.workbookName ?? ""} maxLength={80} />
              <p className="small muted">The Google Sheet the reports are written to, without the year. No two businesses may share one.</p>
            </div>
            <label className="toggle">
              <input type="checkbox" name="autoSend" value="1" defaultChecked={business.autoSend} />
              <span>Send the monthly report automatically</span>
            </label>
            <button type="submit" className="btn btn-primary">Save</button>
          </form>
        )}
      </section>

      {pos ? (
        <section className="card" aria-labelledby="tax-h">
          <h2 id="tax-h">Sales tax</h2>
          <form action={save} className="stack">
            <input type="hidden" name="section" value="tax" />
            <label className="toggle">
              <input type="checkbox" name="salesTaxInRevenue" value="1" defaultChecked={business.salesTaxInRevenue} />
              <span>Include sales tax in revenue (and show it as an expense)</span>
            </label>
            <div className="field"><label htmlFor="expected">Expected rate, %</label><input id="expected" name="expected" className="input" inputMode="decimal" defaultValue={percent(business.salesTaxExpectedRateBps)} /></div>
            <div className="field">
              <label htmlFor="warn">Warn above, %</label>
              <input id="warn" name="warn" className="input" inputMode="decimal" defaultValue={percent(business.salesTaxWarnRateBps)} />
              <p className="small muted">Leave empty for no warning.</p>
            </div>
            <button type="submit" className="btn btn-primary">Save</button>
          </form>
        </section>
      ) : null}

      <section className="card" aria-labelledby="members-h">
        <h2 id="members-h">Members</h2>
        <ul className="list">
          {members.map((m) => (
            <li key={m.id} className="member">
              <div className="grow">
                <div className="member-email">{m.user.name ?? m.user.email}</div>
                <div className="small muted">{m.user.name ? `${m.user.email} · ` : ""}{ROLE_LABEL[m.role]}{m.userId === member.userId ? " · you" : ""}</div>
              </div>
              {owner || m.role !== "OWNER" ? (
                <form action={change} className="row">
                  <input type="hidden" name="id" value={m.id} />
                  <select name="role" className="input member-role" defaultValue={m.role} aria-label={`Role for ${m.user.email}`}>
                    {roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                  </select>
                  <button type="submit" name="op" value="role" className="btn btn-secondary btn-sm">Save</button>
                  <button type="submit" name="op" value="remove" className="btn btn-ghost btn-sm">Remove</button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
        <form action={change} className="stack">
          <input type="hidden" name="op" value="add" />
          <div className="field"><label htmlFor="m-email">Add by email</label><input id="m-email" name="email" type="email" className="input" required autoComplete="off" /></div>
          <div className="field">
            <label htmlFor="m-role">Role</label>
            <select id="m-role" name="role" className="input" defaultValue="VIEWER">
              {roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
            </select>
            <p className="small muted">Viewers read. Admins also change things. Only an owner can add or change owners.</p>
          </div>
          <button type="submit" className="btn btn-secondary">Add member</button>
        </form>
      </section>

      {pos ? (
        <section className="card" aria-labelledby="clover-set-h">
          <h2 id="clover-set-h">Clover connection</h2>
          <p className="small muted">The token is stored encrypted and is never shown again.</p>
          <CloverForm slug={business.slug} merchantId={connector?.externalId ?? ""} saved={!!connector} />
        </section>
      ) : null}
    </>
  );
}
