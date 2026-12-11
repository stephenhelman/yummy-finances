// Locks on things that aren't one tenant's (AppLock): a bank login being synced, a person connecting a bank. A tenant's own
// jobs lock in JobRun (job-lock.ts). One atomic upsert; a lock older than `staleAfter` is taken over, so a crash can't hold it.
import { db } from "@/lib/db";

export async function claimAppLock(key: string, staleAfter: string): Promise<boolean> {
  const changed = await db.$executeRaw`
    INSERT INTO "AppLock" ("key", "startedAt") VALUES (${key}, now())
    ON CONFLICT ("key") DO UPDATE SET "startedAt" = now(), "finishedAt" = NULL
      WHERE "AppLock"."finishedAt" IS NOT NULL OR "AppLock"."startedAt" < now() - ${staleAfter}::interval`;
  return changed === 1;
}

/** A no-op if it was never claimed. */
export async function releaseAppLock(key: string): Promise<void> {
  await db.appLock.updateMany({ where: { key, finishedAt: null }, data: { finishedAt: new Date() } });
}
