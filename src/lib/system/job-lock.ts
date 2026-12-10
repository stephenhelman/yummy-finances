// The job locks, kept in JobRun. These use raw SQL (one atomic upsert each), which a tenant client refuses, so every function
// takes the businessId and filters by it itself.
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";

const PERIOD = "lock";

/**
 * Claims a per-business lock. Returns false if another holder has it. A lock older than `staleAfter` (a Postgres interval,
 * e.g. "10 minutes") is taken over, so a crash or a closed tab can't block the work forever. (One upsert whose WHERE only
 * matches a finished or stale row.)
 */
export async function claimLock(businessId: string, job: string, staleAfter: string): Promise<boolean> {
  const changed = await db.$executeRaw`
    INSERT INTO "JobRun" ("id", "businessId", "job", "period", "status", "startedAt")
    VALUES (${randomUUID()}, ${businessId}, ${job}, ${PERIOD}, 'RUNNING', now())
    ON CONFLICT ("businessId", "job", "period") DO UPDATE
      SET "status" = 'RUNNING', "startedAt" = now(), "finishedAt" = NULL, "error" = NULL
      WHERE "JobRun"."status" <> 'RUNNING' OR "JobRun"."startedAt" < now() - ${staleAfter}::interval`;
  return changed === 1;
}

/** Releases a lock; a no-op if it was never claimed. `error` records the run as failed. */
export async function releaseLock(businessId: string, job: string, error?: string): Promise<void> {
  await db.jobRun.updateMany({
    where: { businessId, job, period: PERIOD, status: "RUNNING" },
    data: { status: error ? "FAILED" : "SUCCEEDED", finishedAt: new Date(), error: error?.slice(0, 500) ?? null },
  });
}

// Per-period cron idempotency (unique on business + job + period). A period that SUCCEEDED is never run again; a FAILED one,
// or a RUNNING one older than `staleAfter` (a crash), can be claimed again. Returns false when there is nothing to do.
export async function claimPeriodJob(businessId: string, job: string, period: string, staleAfter = "15 minutes"): Promise<boolean> {
  const changed = await db.$executeRaw`
    INSERT INTO "JobRun" ("id", "businessId", "job", "period", "status", "startedAt")
    VALUES (${randomUUID()}, ${businessId}, ${job}, ${period}, 'RUNNING', now())
    ON CONFLICT ("businessId", "job", "period") DO UPDATE
      SET "status" = 'RUNNING', "startedAt" = now(), "finishedAt" = NULL, "error" = NULL
      WHERE "JobRun"."status" = 'FAILED' OR ("JobRun"."status" = 'RUNNING' AND "JobRun"."startedAt" < now() - ${staleAfter}::interval)`;
  return changed === 1;
}

export async function finishPeriodJob(businessId: string, job: string, period: string, error?: string): Promise<void> {
  await db.jobRun.updateMany({
    where: { businessId, job, period },
    data: { status: error ? "FAILED" : "SUCCEEDED", finishedAt: new Date(), error: error?.slice(0, 500) ?? null },
  });
}
