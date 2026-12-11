import type { PrismaClient } from "@/generated/prisma/client";
import { cloverErrorCode, loadClover, recordCloverStatus } from "@/lib/clover/credentials";
import { syncCloverMonth, type CloverSyncReport } from "@/lib/clover/sync";
import { currentMonth } from "@/lib/dates";
import { formatDateTime } from "@/lib/format";
import { getPlaid, plaidErrorSummary } from "@/lib/plaid";
import { syncPlaidItem } from "@/lib/plaid/sync";
import { syncBanks, type BankSyncResult } from "@/lib/plaid/sync-all";
import { summarizeSync, type SyncSummary } from "@/lib/sync-summary";
import type { TenantScope } from "@/lib/system/scope";

// The manual-sync lock (src/lib/system/job-lock.ts), shared with the monthly close.
export const SYNC_JOB = "sync-now";
export const SYNC_STALE_AFTER = "10 minutes"; // a crashed run can't block syncing forever

export type ManualSyncResult = {
  plaid: { ok: true; banks: BankSyncResult[] } | { ok: false; error: string }; // banks is empty when none is connected
  clover: { ok: true; report: CloverSyncReport | null } | { ok: false; error: string }; // report is null when no POS is connected
};

/** Plaid transactions for every connected bank, then Clover for the current month plus its two-month lookback. Failures are independent. */
export async function runManualSync(scope: TenantScope, business: { id: string; slug: string; timezone: string }): Promise<ManualSyncResult> {
  const out: ManualSyncResult = { plaid: { ok: false, error: "not run" }, clover: { ok: false, error: "not run" } };

  try {
    const { env } = getPlaid();
    const items = await scope.banks.list(env);
    out.plaid = { ok: true, banks: await syncBanks(items, (id) => syncPlaidItem(scope, id), plaidErrorSummary) };
  } catch (e) {
    out.plaid = { ok: false, error: plaidErrorSummary(e) }; // message only: never the SDK error object
  }

  try {
    const month = currentMonth(new Date(), business.timezone);
    const clover = await loadClover(scope.db, business);
    if (clover) console.info(`Clover sync: credentials from ${clover.source}`); // never the credentials themselves
    out.clover = { ok: true, report: clover ? await syncCloverMonth(scope.db, { businessId: business.id, timezone: business.timezone, month, client: clover.client }) : null };
    if (clover) await recordCloverStatus(scope.db, business.id, null);
  } catch (e) {
    const code = cloverErrorCode(e);
    if (code) await recordCloverStatus(scope.db, business.id, code);
    out.clover = { ok: false, error: e instanceof Error ? e.message : "Clover sync failed" };
  }
  return out;
}

const RESULT_ACTION = "sync_result";

/** Runs a manual sync, records a plain-language summary (shown on the dashboard) and returns both. */
export async function runAndRecordManualSync(scope: TenantScope, business: { id: string; slug: string; timezone: string }, actor: string) {
  const result = await runManualSync(scope, business);
  const now = new Date();
  const summary = summarizeSync(result, now, formatDateTime(now, business.timezone));
  await scope.db.auditLog.create({
    data: { businessId: business.id, actor, action: RESULT_ACTION, entity: "sync", payload: summary as unknown as object },
  });
  return { result, summary };
}

export async function getLastSyncSummary(db: Pick<PrismaClient, "auditLog">, businessId: string): Promise<SyncSummary | null> {
  const row = await db.auditLog.findFirst({ where: { businessId, action: RESULT_ACTION }, orderBy: { createdAt: "desc" } });
  return (row?.payload as unknown as SyncSummary | null) ?? null;
}

/** When Clover last synced successfully through the app, or null. */
export async function getLastCloverSyncAt(db: Pick<PrismaClient, "auditLog">, businessId: string): Promise<Date | null> {
  const row = await db.auditLog.findFirst({
    where: { businessId, action: RESULT_ACTION, payload: { path: ["cloverOk"], equals: true } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}
