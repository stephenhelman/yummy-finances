import { NextResponse } from "next/server";
import { requireTenantApi } from "@/lib/system/request-tenant";
import { isSameOrigin } from "@/lib/request";
import { runAndRecordManualSync, SYNC_JOB, SYNC_STALE_AFTER } from "@/lib/sync-now";
import { claimLock, releaseLock } from "@/lib/system/job-lock";

// A first sync pulls up to 730 days of transactions and three months of Clover data.
export const maxDuration = 300;

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const access = await requireTenantApi((await params).slug, "ADMIN");
  if (access instanceof Response) return access;
  const { business, scope, member: admin } = access;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });

  if (!(await claimLock(business.id, SYNC_JOB, SYNC_STALE_AFTER))) {
    return NextResponse.json({ error: "already_running", message: "A sync is already running. Try again in a minute." }, { status: 409 });
  }
  try {
    const { result, summary } = await runAndRecordManualSync(scope, business, admin.actor);
    await releaseLock(business.id, SYNC_JOB, summary.ok ? undefined : "one or more sources failed");
    return NextResponse.json({ summary, result });
  } catch (e) {
    await releaseLock(business.id, SYNC_JOB, e instanceof Error ? e.message : "failed");
    console.error("sync-now failed:", e instanceof Error ? e.message : "unknown");
    return NextResponse.json({ error: "sync_failed", message: "Sync failed unexpectedly." }, { status: 500 });
  }
}
