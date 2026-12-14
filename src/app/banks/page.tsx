import type { Metadata } from "next";
import { Notice } from "@/components/review/txn-card";
import { formatDateTime } from "@/lib/format";
import { PlaidItemUnusableError, unlockItemToken } from "@/lib/plaid-item";
import { resolvePlaidEnv } from "@/lib/plaid-config";
import { RECONNECT_STATUSES } from "@/lib/plaid-health";
import { requireUser } from "@/lib/system/request-user";
import { addStatementAccountAction, askMoveAction } from "./actions";
import { CheckHealthButton, ConnectButton } from "./connect-button";

export const metadata: Metadata = { title: "My banks" };

const STATUS: Record<string, { label: string; tone: "ok" | "warn" | "bad"; help: string }> = {
  OK: { label: "Connected", tone: "ok", help: "This bank is connected." },
  LOGIN_REQUIRED: { label: "Sign in again", tone: "warn", help: "Your bank needs you to sign in again before more transactions can be pulled." },
  PENDING_EXPIRATION: { label: "Reconnect soon", tone: "warn", help: "Your bank's permission is about to expire. Reconnect to keep syncing." },
  ERROR: { label: "Problem", tone: "bad", help: "There's a problem on the bank's side. This usually clears up on its own." },
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function BanksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser();
  if (!user) {
    return (
      <section className="card stack">
        <h1>My banks</h1>
        <p className="alert alert-warn" role="alert">You are signed in as nobody in particular (local development without a platform admin), so there are no bank logins to show.</p>
      </section>
    );
  }
  const sp = await searchParams;
  const { banks } = user;

  let env: string;
  let envError: string | null = null;
  try {
    env = resolvePlaidEnv();
  } catch (e) {
    env = "unavailable";
    envError = (e as Error).message;
  }
  const items = envError ? [] : await banks.listWithAccounts(env);
  const others = envError ? [] : await banks.listOtherEnvironments(env);
  const statementOnly = await banks.statementAccounts();
  // where an account may go: the businesses this person owns or administers
  const tenants = (await user.tenants()).filter((m) => m.role === "OWNER" || m.role === "ADMIN").map((m) => m.business);
  const tz = (await user.tenants())[0]?.business.timezone ?? "America/Denver";

  return (
    <>
      <h1>My banks</h1>
      <Notice notice={one(sp.notice)} error={one(sp.error)} />

      <section className="card stack" aria-labelledby="connect-h">
        <h2 id="connect-h">Bank logins</h2>
        <p className="small muted">Plaid environment: {env}. These are the bank logins you signed in with. Only you see and manage them; each account is assigned to one business, or left unassigned, below.</p>
        {envError ? <p role="alert" className="alert alert-bad">{envError}</p> : null}
        {others.length ? <p className="small muted">Not used here, from another Plaid environment: {others.map((o) => `${o.institutionName ?? "a bank"} (${o.environment})`).join(", ")}.</p> : null}
        {envError ? null : <ConnectButton label={items.length ? "Add another bank" : "Connect your bank"} />}
        <p className="small muted">A second login at a bank you already have is fine. The same login twice is refused.</p>
      </section>

      {items.map((item) => {
        let problem: string | null = null;
        try {
          unlockItemToken(item, env);
        } catch (e) {
          if (e instanceof PlaidItemUnusableError) problem = e.message;
          else throw e;
        }
        const needsReconnect = !problem && RECONNECT_STATUSES.includes(item.status);
        const status = STATUS[item.status];
        const name = item.institutionName ?? "Your bank";
        return (
          <section key={item.id} className="card" aria-labelledby={`bank-${item.id}`}>
            <div className="card-title">
              <h2 id={`bank-${item.id}`}>{name}</h2>
              {!problem && status ? <span className={`badge badge-${status.tone}`}>{status.label}</span> : null}
            </div>
            <div className="stack">
              <p className="small muted">
                Connected {formatDateTime(item.createdAt, tz)}
                {item.lastSyncAt ? ` · last synced ${formatDateTime(item.lastSyncAt, tz)}` : ""}
                {item.lastErrorCode ? ` · ${item.lastErrorCode}` : ""}
              </p>
              {problem ? <div className="alert alert-bad" role="alert"><strong>This connection can&rsquo;t be used here</strong><p>{problem}</p></div> : status ? <p>{status.help}</p> : null}
              {problem ? null : needsReconnect ? <ConnectButton mode="reconnect" itemId={item.id} label={`Reconnect ${name}`} /> : <div><CheckHealthButton itemId={item.id} /></div>}

              <h3>Accounts</h3>
              <p className="small muted">Each account belongs to one business&rsquo;s books, or to none. Moving one is explained before it happens.</p>
              <ul className="list">
                {item.accounts.map((a) => <AccountRow key={a.id} account={a} tenants={tenants} />)}
              </ul>
            </div>
          </section>
        );
      })}

      {statementOnly.length ? (
        <section className="card stack" aria-labelledby="statement-h">
          <h2 id="statement-h">Statement-only accounts</h2>
          <p className="small muted">These have no bank connection: their transactions come from uploaded statements. They move between businesses like any account.</p>
          <ul className="list">
            {statementOnly.map((a) => <AccountRow key={a.id} account={a} tenants={tenants} institution={a.institutionName} />)}
          </ul>
        </section>
      ) : null}

      {tenants.length ? (
        <section className="card stack" aria-labelledby="add-h">
          <h2 id="add-h">Add a statement-only account</h2>
          <p className="small muted">For an account you won&rsquo;t connect to the bank. If you connect it later, with the same last four digits, it keeps its history.</p>
          <form action={addStatementAccountAction} className="stack">
            <select aria-label="Bank" name="institution" className="input" required>
              <option value="Bank of America">Bank of America</option>
              <option value="Chase">Chase</option>
            </select>
            <select aria-label="Kind of account" name="kind" className="input" required>
              <option value="checking">Checking</option>
              <option value="savings">Savings</option>
              <option value="credit card">Credit card</option>
            </select>
            <input aria-label="Name" name="name" className="input" placeholder="Name, e.g. Savings" required maxLength={60} />
            <input aria-label="Last four digits" name="mask" className="input" placeholder="Last 4 digits" required inputMode="numeric" pattern="\d{4}" maxLength={4} />
            <select aria-label="Business" name="businessId" className="input" required>
              {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <div><button type="submit" className="btn btn-secondary">Add account</button></div>
          </form>
        </section>
      ) : null}
    </>
  );
}

type Row = { id: string; name: string; mask: string | null; type: string | null; subtype: string | null; businessId: string | null; business: { id: string; name: string } | null };

/** One account and the control that moves it. `institution` is named where the card around it doesn't say the bank. */
function AccountRow({ account: a, tenants, institution }: { account: Row; tenants: readonly { id: string; name: string }[]; institution?: string | null }) {
  return (
    <li>
      <div className="grow">
        <div>{institution ? `${institution} · ` : ""}{a.name}{a.mask ? ` ••••${a.mask}` : ""}</div>
        <div className="small muted">{a.subtype ?? a.type} · {a.business ? a.business.name : "Unassigned"}</div>
      </div>
      <form action={askMoveAction} className="row">
        <input type="hidden" name="accountId" value={a.id} />
        <select aria-label={`Business for ${a.name}`} name="to" className="input" defaultValue={a.businessId ?? ""}>
          <option value="">Unassigned</option>
          {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          {a.business && !tenants.some((t) => t.id === a.business!.id) ? <option value={a.business.id} disabled>{a.business.name} (you are not an admin)</option> : null}
        </select>
        <button type="submit" className="btn btn-secondary btn-sm">Move…</button>
      </form>
    </li>
  );
}
