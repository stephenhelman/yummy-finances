import { appUrl, tenantPath } from "@/lib/paths";
import { resolvePlaidEnv } from "@/lib/plaid-config";
import type { BankSyncResult } from "@/lib/plaid/sync-all";
import { prismaCloseDeps } from "@/lib/report/close-store";
import type { CloseCronDeps, NudgeDeps } from "@/lib/report/cron-jobs";
import { mailNotice, type MailTenant } from "@/lib/report/mailer";
import { loadTxnViews } from "@/lib/review/queries";
import { reviewQueue } from "@/lib/review/view";
import { SYNC_JOB, SYNC_STALE_AFTER, syncTenantClover } from "@/lib/sync-now";
import { claimLock, claimPeriodJob, finishPeriodJob, releaseLock } from "@/lib/system/job-lock";
import type { TenantScope } from "@/lib/system/scope";

// Wires one tenant's monthly jobs (cron-jobs.ts) to the database, the mailer and the syncs.

type Business = MailTenant & { id: string; slug: string; name: string; timezone: string; salesTaxInRevenue: boolean; reportRecipients: string[] };

function base(scope: TenantScope, business: Business, now: () => Date) {
  return {
    now,
    timezone: business.timezone,
    claim: (job: string, period: string) => claimPeriodJob(business.id, job, period),
    finish: (job: string, period: string, error?: string) => finishPeriodJob(business.id, job, period, error),
    // notices are for the people who can do something about them: the tenant's owners and admins
    notify: async (subject: string, body: string) => {
      const to = await scope.members.emails(["OWNER", "ADMIN"]);
      if (!to.length) throw new Error("this business has no owner or admin to notify");
      await mailNotice(business, { to, subject, body });
    },
    link: (sub: string) => appUrl(tenantPath(business.slug, sub)),
  };
}

export async function unreviewedIn(scope: TenantScope, businessId: string, month: string): Promise<number> {
  return reviewQueue(await loadTxnViews(scope.db, businessId, { reviewOnly: true })).filter((t) => t.month === month).length;
}

export function nudgeDeps(scope: TenantScope, business: Business, now: () => Date = () => new Date()): NudgeDeps {
  return { ...base(scope, business, now), unreviewed: (month) => unreviewedIn(scope, business.id, month) };
}

/** What would stop this tenant's report being locked and sent unattended, apart from unreviewed transactions. */
export async function closeProblems(scope: TenantScope, business: Business): Promise<string[]> {
  const out: string[] = [];
  const items = await scope.banks.list(resolvePlaidEnv());
  if (!items.length) out.push("no bank is connected");
  for (const i of items) if (i.status !== "OK") out.push(`${i.institutionName ?? "a bank"} needs attention (${i.status.toLowerCase().replace(/_/g, " ")})`);
  // checked before locking: a locked month with nobody to send it to would just sit there
  if (!business.reportRecipients.length) out.push("no report recipients are set");
  return out;
}

/** `banks` are the results for this tenant's bank logins, which the job synced (once each) before getting here. */
export function closeCronDeps(scope: TenantScope, business: Business, banks: BankSyncResult[], now: () => Date = () => new Date()): CloseCronDeps {
  return {
    ...base(scope, business, now),
    close: prismaCloseDeps(scope, business, "monthly-close", now),
    bankProblems: () => closeProblems(scope, business),
    sync: async () => {
      const problems = banks.filter((b) => b.result.outcome !== "synced").map((b) => `${b.institution ?? "a bank"} didn't sync`);
      if (!(await claimLock(business.id, SYNC_JOB, SYNC_STALE_AFTER))) return { problems: [...problems, "another sync was already running"] };
      const clover = await syncTenantClover(scope, business);
      if (!clover.ok) problems.push(`Clover sync failed: ${clover.error}`);
      await releaseLock(business.id, SYNC_JOB, clover.ok ? undefined : clover.error);
      return { problems };
    },
  };
}
