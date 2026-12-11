// The monthly jobs across every tenant. A tenant takes part when it is a business with autoSend on AND REPORTS_AUTO_SEND is
// "true" (the master switch). Bank logins are synced once each, then tenants are handled one at a time; one tenant failing is
// reported and the others carry on.
//
// The function has 300 seconds. A new tenant is only started within the time budget; the rest are "deferred" and picked up by
// the next day's run (vercel.json), which JobRun makes safe: a tenant whose month is done is skipped. A failed or blocked run
// is NOT repeated by itself (it already sent its notice): `retry` does that.
import type { BankSyncResult } from "@/lib/plaid/sync-all";
import { syncBanks } from "@/lib/plaid/sync-all";
import { getPlaid, plaidErrorSummary } from "@/lib/plaid";
import { syncPlaidItem } from "@/lib/plaid/sync";
import { hasPos } from "@/lib/clover/credentials";
import { autoSendEnabled, monthlyClose, reviewNudge } from "@/lib/report/cron-jobs";
import { closeCronDeps, closeProblems, nudgeDeps, unreviewedIn } from "@/lib/report/cron-store";
import { autoBlockers } from "@/lib/report/close";
import { buildLiveReport } from "@/lib/report/load";
import { classificationIsReady } from "@/lib/review/gate";
import { previousMonth } from "@/lib/dates";
import { db } from "@/lib/db";
import { systemScope, type TenantScope } from "@/lib/system/scope";
import { listTenants, type Tenant } from "@/lib/tenant";

export type CronKind = "review-nudge" | "monthly-close";
export const CRON_BUDGET_MS = 150_000; // leaves room for the last tenant's sync and email

export type TenantResult = { tenant: string; status: string; month?: string; [extra: string]: unknown };

export type CronOptions = {
  env?: Record<string, string | undefined>;
  now?: () => number;
  budgetMs?: number;
  /** Run failed and blocked months again. */
  retry?: boolean;
};

const STALE_MS = 15 * 60_000;

/** Whether this tenant's job for `month` still has to run. */
async function isDue(scope: TenantScope, businessId: string, job: CronKind, month: string, retry: boolean, now: number): Promise<boolean> {
  const row = await scope.db.jobRun.findFirst({ where: { businessId, job, period: month }, select: { status: true, startedAt: true } });
  if (!row) return true;
  if (row.status === "FAILED") return retry;
  return row.status === "RUNNING" && now - row.startedAt.getTime() > STALE_MS; // a run that was cut off
}

/** Every bank login of these tenants, synced once however many tenants it serves. */
async function syncItemsOnce(tenants: { id: string }[], inBudget: () => boolean): Promise<Map<string, BankSyncResult[]>> {
  const byTenant = new Map<string, BankSyncResult[]>();
  const done = new Map<string, BankSyncResult>();
  let env: string;
  try {
    env = getPlaid().env;
  } catch (e) {
    const failed: BankSyncResult = { itemId: "", institution: null, result: { outcome: "failed", error: plaidErrorSummary(e) } };
    return new Map(tenants.map((t) => [t.id, [failed]]));
  }
  for (const [n, t] of tenants.entries()) {
    if (n > 0 && !inBudget()) break; // a tenant left out of the map waits for the next run
    const scope = systemScope(t.id);
    const items = await scope.banks.list(env);
    const fresh = items.filter((i) => !done.has(i.id));
    for (const r of await syncBanks(fresh, (id) => syncPlaidItem(scope, id), plaidErrorSummary)) done.set(r.itemId, r);
    byTenant.set(t.id, items.map((i) => done.get(i.id)!));
  }
  return byTenant;
}

export async function runCron(kind: CronKind, opts: CronOptions = {}): Promise<{ status: "disabled" | "ran"; tenants: TenantResult[] }> {
  const env = opts.env ?? process.env;
  if (!autoSendEnabled(env)) return { status: "disabled", tenants: [] };
  const now = opts.now ?? Date.now;
  const started = now();
  const clock = () => new Date(now()); // the same time decides what is due and what is run
  const inBudget = () => now() - started < (opts.budgetMs ?? CRON_BUDGET_MS);

  const out: TenantResult[] = [];
  const due: { tenant: Tenant; month: string }[] = [];
  for (const tenant of await listTenants(db)) {
    if (tenant.type !== "BUSINESS" || !tenant.autoSend) continue;
    try {
      const scope = systemScope(tenant.id);
      const month = previousMonth(new Date(now()), tenant.timezone);
      if (!(await classificationIsReady(scope.db, tenant.id))) out.push({ tenant: tenant.slug, status: "skipped_not_categorized" });
      else if (!(await isDue(scope, tenant.id, kind, month, !!opts.retry, now()))) out.push({ tenant: tenant.slug, status: "already_done", month });
      else due.push({ tenant, month });
    } catch (e) {
      out.push(failure(kind, tenant, e));
    }
  }

  const banks = kind === "monthly-close" ? await syncItemsOnce(due.map((d) => d.tenant), inBudget) : null;

  let handled = 0;
  for (const { tenant, month } of due) {
    // the first one always runs, so every invocation makes progress
    if ((handled > 0 && !inBudget()) || (banks && !banks.has(tenant.id))) {
      out.push({ tenant: tenant.slug, status: "deferred", month });
      continue;
    }
    handled++;
    try {
      const scope = systemScope(tenant.id);
      const result = banks ? await monthlyClose(closeCronDeps(scope, tenant, banks.get(tenant.id)!, clock), env) : await reviewNudge(nudgeDeps(scope, tenant, clock), env);
      out.push({ tenant: tenant.slug, ...result });
    } catch (e) {
      out.push(failure(kind, tenant, e));
    }
  }
  return { status: "ran", tenants: out };
}

function failure(kind: CronKind, tenant: Tenant, e: unknown): TenantResult {
  console.error(`${kind} failed for ${tenant.slug}:`, e instanceof Error ? e.message : "unknown");
  return { tenant: tenant.slug, status: "failed" };
}

/**
 * What the job would do for each business, whatever the switches say. Reads only: no sync, no lock, no JobRun row, no mail.
 * The close's blockers are judged on the data as it is now (the real run syncs first). Counts only: no addresses.
 */
export async function dryRunCron(kind: CronKind, opts: CronOptions = {}): Promise<{ status: "dry_run"; masterSwitch: boolean; tenants: TenantResult[] }> {
  const env = opts.env ?? process.env;
  const masterSwitch = autoSendEnabled(env);
  const at = new Date((opts.now ?? Date.now)());
  const out: TenantResult[] = [];
  for (const tenant of await listTenants(db)) {
    if (tenant.type !== "BUSINESS") continue;
    try {
      const scope = systemScope(tenant.id);
      const month = previousMonth(at, tenant.timezone);
      const base = { tenant: tenant.slug, month, autoSend: tenant.autoSend };
      if (!(await classificationIsReady(scope.db, tenant.id))) {
        out.push({ ...base, status: "skipped_not_categorized" });
        continue;
      }
      const run = await scope.db.jobRun.findFirst({ where: { businessId: tenant.id, job: kind, period: month }, select: { status: true } });
      const off = !masterSwitch || !tenant.autoSend;
      const unreviewed = await unreviewedIn(scope, tenant.id, month);
      const notice = (await scope.members.emails(["OWNER", "ADMIN"])).length;
      if (kind === "review-nudge") {
        const would = unreviewed ? `email ${notice} owner/admin about ${unreviewed} unreviewed` : "send nothing: nothing to review";
        out.push({ ...base, status: off ? "off" : run ? "already_run" : "due", lastRun: run?.status ?? null, unreviewed, would });
        continue;
      }
      const snapshot = await scope.db.monthSnapshot.findFirst({ where: { businessId: tenant.id, month }, select: { status: true, emailSentAt: true } });
      const blockers = autoBlockers(await buildLiveReport(scope.db, tenant, month), await closeProblems(scope, tenant));
      const would = snapshot?.emailSentAt
        ? "send nothing: already sent"
        : blockers.length
          ? `not lock; email ${notice} owner/admin why`
          : `lock and email the report to ${tenant.reportRecipients.length} recipient(s)`;
      const banks = (await scope.banks.list(getPlaid().env)).length;
      out.push({ ...base, status: off ? "off" : run ? "already_run" : "due", lastRun: run?.status ?? null, locked: snapshot?.status === "LOCKED", unreviewed, blockers, banksToSync: banks, clover: await hasPos(scope.db, tenant), recipients: tenant.reportRecipients.length, workbook: tenant.workbookName, would });
    } catch (e) {
      out.push(failure(kind, tenant, e));
    }
  }
  return { status: "dry_run", masterSwitch, tenants: out };
}
