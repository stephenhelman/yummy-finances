import { NextResponse } from "next/server";
import { rejectUnlessCron } from "@/lib/cron";
import { dryRunCron, runCron } from "@/lib/system/cron-run";

// 3rd of the month (and the 4th, for whoever didn't fit): each business's owners and admins get a plain email saying how many of
// last month's bank transactions still need review.
// Needs REPORTS_AUTO_SEND=true AND the business's autoSend (src/lib/system/cron-run.ts). Idempotent per business and month.
// `?dryRun=1` says what it would do and does nothing. `?retry=1` runs failed or blocked months again.
// Auth: `Authorization: Bearer $CRON_SECRET` (what Vercel Cron sends). No addresses in the response.
export const maxDuration = 300;

async function handle(request: Request) {
  const denied = rejectUnlessCron(request);
  if (denied) return denied;
  const query = new URL(request.url).searchParams;
  try {
    if (query.get("dryRun") === "1") return NextResponse.json({ ok: true, ...(await dryRunCron("review-nudge")) });
    const result = await runCron("review-nudge", { retry: query.get("retry") === "1" });
    return NextResponse.json({ ok: !result.tenants.some((t) => t.status === "failed" || t.status === "send_failed"), ...result });
  } catch (e) {
    console.error("review-nudge failed:", e instanceof Error ? e.message : "unknown");
    return NextResponse.json({ ok: false, error: "review nudge failed" }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
