import type { Metadata } from "next";
import { requireTenant } from "@/lib/system/request-tenant";
import { formatDateTime } from "@/lib/format";
import { PlaidItemUnusableError, unlockItemToken } from "@/lib/plaid-item";
import { resolvePlaidEnv } from "@/lib/plaid-config";
import { RECONNECT_STATUSES } from "@/lib/plaid-health";
import { getLastSyncSummary } from "@/lib/sync-now";
import { setAccountIncluded } from "./actions";
import Link from "next/link";
import { SyncNowButton } from "./sync-now-button";

export const metadata: Metadata = { title: "Connections" };

const STATUS: Record<string, { label: string; tone: "ok" | "warn" | "bad"; help: string }> = {
  OK: { label: "Connected", tone: "ok", help: "This bank is connected." },
  LOGIN_REQUIRED: { label: "Sign in again", tone: "warn", help: "Your bank needs you to sign in again before more transactions can be pulled." },
  PENDING_EXPIRATION: { label: "Reconnect soon", tone: "warn", help: "Your bank's permission is about to expire. Reconnect to keep syncing." },
  ERROR: { label: "Problem", tone: "bad", help: "There's a problem on the bank's side. This usually clears up on its own." },
};

const CONNECTOR = {
  OK: { label: "Connected", tone: "ok" },
  ERROR: { label: "Problem", tone: "bad" },
  UNCHECKED: { label: "Not checked", tone: "neutral" },
} as const;

export default async function ConnectionsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { business, scope, member } = await requireTenant((await params).slug, "VIEWER");
  const toggleAccount = setAccountIncluded.bind(null, business.slug);

  let env: string;
  let envError: string | null = null;
  try {
    env = resolvePlaidEnv();
  } catch (e) {
    env = "unavailable";
    envError = (e as Error).message;
  }

  const items = envError ? [] : await scope.banks.listWithAccounts(env);
  // Expected after copying a DB between environments: rows from another Plaid environment, or
  // encrypted with another key. Say so plainly instead of failing.
  const otherEnvItems = envError ? [] : await scope.banks.listOtherEnvironments(env);
  const lastSync = await getLastSyncSummary(scope.db, business.id);
  const statementOnly = await scope.db.bankAccount.findMany({ where: { businessId: business.id, plaidItemId: null }, orderBy: [{ institutionName: "asc" }, { name: "asc" }] });
  // never the credentials: only what the card shows
  const connector = await scope.db.connector.findFirst({
    where: { businessId: business.id, type: "CLOVER" },
    select: { externalName: true, status: true, lastCheckedAt: true, lastErrorCode: true },
  });
  const pos = connector !== null;

  return (
    <>
      <h1>Connections</h1>

      <section className="card" aria-labelledby="env-h">
        <h2 id="env-h">Banks</h2>
        <p className="small muted">Plaid environment: {env}</p>
        {envError ? <p role="alert" className="alert alert-bad">{envError}</p> : null}
        {otherEnvItems.length ? (
          <p className="small muted">
            Not used here, from another Plaid environment: {otherEnvItems.map((o) => `${o.institutionName ?? "a bank"} (${o.environment})`).join(", ")}.
          </p>
        ) : null}
        {envError ? null : (
          <div className="stack">
            <p className="small muted">
              {items.length
                ? "Only the accounts assigned to this business are used here. Each bank is synced on its own, so one that needs attention never holds up the others."
                : "No bank account is assigned to this business yet."}
            </p>
            <p className="small">
              Bank logins belong to the person who signed in at the bank. They connect a bank, and choose which business each of its accounts goes to, on <Link href="/banks">My banks</Link>.
            </p>
          </div>
        )}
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
        const owner = item.ownerUser ? item.ownerUser.name ?? item.ownerUser.email : null;
        const mine = !!member.userId && item.ownerUserId === member.userId;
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
                Connected {formatDateTime(item.createdAt, business.timezone)}
                {item.lastSyncAt ? ` · last synced ${formatDateTime(item.lastSyncAt, business.timezone)}` : ""}
                {item.lastErrorCode ? ` · ${item.lastErrorCode}` : ""}
              </p>
              {problem ? (
                <div className="alert alert-bad" role="alert"><strong>This connection can&rsquo;t be used here</strong><p>{problem}</p></div>
              ) : status ? (
                <p>{status.help}</p>
              ) : null}
              <p className="small muted">
                {mine
                  ? <>Your login: you can reconnect it on <Link href="/banks">My banks</Link>.</>
                  : owner
                    ? `Only ${owner} can reconnect this bank: it is their login.`
                    : "Nobody is recorded as owning this login yet, so it can't be reconnected until an owner is set."}
              </p>

              <h3>Accounts</h3>
              <p className="small muted">
                {needsReconnect ? "You can change these again once the bank is reconnected." : "Only accounts marked “synced” are used for your numbers."}
              </p>
              <ul className="list">
                {item.accounts.map((a) => (
                  <li key={a.id}>
                    <div className="grow">
                      <div>{a.name}{a.mask ? ` ••••${a.mask}` : ""}</div>
                      <div className="small muted">{a.subtype ?? a.type} · {a.included ? "synced" : "not synced"}</div>
                    </div>
                    {needsReconnect ? null : (
                      <form action={toggleAccount}>
                        <input type="hidden" name="accountId" value={a.id} />
                        <input type="hidden" name="included" value={a.included ? "false" : "true"} />
                        <button type="submit" className="btn btn-secondary btn-sm">{a.included ? "Stop syncing" : "Sync"}</button>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </section>
        );
      })}

      {statementOnly.length ? (
        <section className="card stack" aria-labelledby="statement-h">
          <h2 id="statement-h">Statement-only accounts</h2>
          <p className="small muted">No bank connection: their transactions come from uploaded statements. Only accounts marked “synced” are used for your numbers.</p>
          <ul className="list">
            {statementOnly.map((a) => (
              <li key={a.id}>
                <div className="grow">
                  <div>{a.institutionName} · {a.name}{a.mask ? ` ••••${a.mask}` : ""}</div>
                  <div className="small muted">{a.subtype ?? a.type} · {a.included ? "synced" : "not synced"}</div>
                </div>
                <form action={toggleAccount}>
                  <input type="hidden" name="accountId" value={a.id} />
                  <input type="hidden" name="included" value={a.included ? "false" : "true"} />
                  <button type="submit" className="btn btn-secondary btn-sm">{a.included ? "Stop syncing" : "Sync"}</button>
                </form>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {connector ? (
        <section className="card" aria-labelledby="pos-h">
          <div className="card-title">
            <h2 id="pos-h">Point of sale</h2>
            <span className={`badge badge-${CONNECTOR[connector.status].tone}`}>{CONNECTOR[connector.status].label}</span>
          </div>
          <p>Clover{connector.externalName ? ` · ${connector.externalName}` : ""}</p>
          <p className="small muted">
            {connector.lastCheckedAt ? `Last checked ${formatDateTime(connector.lastCheckedAt, business.timezone)}` : "Not checked yet"}
            {connector.lastErrorCode ? ` · ${connector.lastErrorCode}` : ""}
          </p>
        </section>
      ) : null}

      <section className="card" aria-labelledby="sync-h">
        <h2 id="sync-h">Sync now</h2>
        <p className="small muted">Pulls the latest transactions from every connected bank{pos ? <> and this month&rsquo;s Clover sales (plus the two months before it)</> : null}.</p>
        <SyncNowButton slug={business.slug} last={lastSync} />
      </section>
    </>
  );
}
