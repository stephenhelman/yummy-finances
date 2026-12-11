import { NextResponse } from "next/server";
import { ImportRefused, importCloverConnector } from "@/lib/clover/import";
import { rejectUnlessCron } from "@/lib/cron";
import { shopJob } from "@/lib/system/jobs-context";

// Encrypts this environment's Clover token and merchant id into the shop's Connector. Runs inside the deployed environment,
// so production credentials never leave it. Auth: `Authorization: Bearer $CRON_SECRET`. No body. Idempotent. Counts only.
export const maxDuration = 60;

export async function POST(request: Request) {
  const denied = rejectUnlessCron(request);
  if (denied) return denied;
  try {
    const job = await shopJob(); // the env Clover credentials are the shop's
    if (!job) return NextResponse.json({ ok: false, error: "No business row: run the seed first" }, { status: 409 });
    return NextResponse.json({ ok: true, ...(await importCloverConnector(job.scope.db, job.business.id)) });
  } catch (e) {
    if (e instanceof ImportRefused) return NextResponse.json({ ok: false, error: e.message }, { status: 400 });
    // the name only: a database error message can quote the values it was given
    console.error("import-clover-connector failed:", e instanceof Error ? e.name : "unknown error");
    return NextResponse.json({ ok: false, error: "import failed" }, { status: 500 });
  }
}
