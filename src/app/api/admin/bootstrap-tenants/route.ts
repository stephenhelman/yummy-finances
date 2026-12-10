import { NextResponse } from "next/server";
import { BootstrapRefused } from "@/lib/system/bootstrap-tenants";
import { runBootstrap } from "@/lib/system/jobs-context";
import { rejectUnlessCron } from "@/lib/cron";
import { adminEmails } from "@/lib/env";

// Creates the first users, shop memberships and bank ownership (src/lib/bootstrap-tenants.ts). Runs inside the deployed
// environment. Auth: `Authorization: Bearer $CRON_SECRET`. Body: { platformAdminEmail, ownerEmail, force? }.
// Idempotent. Response: counts only (no ids, no addresses).
export const maxDuration = 60;

export async function POST(request: Request) {
  const denied = rejectUnlessCron(request);
  if (denied) return denied;
  try {
    const body: unknown = await request.json().catch(() => null);
    const report = await runBootstrap(body, { allowed: adminEmails(), actor: "bootstrap" });
    return NextResponse.json({ ok: true, ...report });
  } catch (e) {
    if (e instanceof BootstrapRefused) return NextResponse.json({ ok: false, error: e.message }, { status: 400 });
    // the name only: a database error message can quote the values it was given
    console.error("bootstrap-tenants failed:", e instanceof Error ? e.name : "unknown error");
    return NextResponse.json({ ok: false, error: "bootstrap failed" }, { status: 500 });
  }
}
