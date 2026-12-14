"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { SHOP_SLUG, type Tenant } from "@/lib/tenant";
import type { TenantDb } from "@/lib/system/tenant-db";
import { claimLock, releaseLock } from "@/lib/system/job-lock";
import { classificationIsReady, withMessage } from "@/lib/review/gate";
import { lockEligibility } from "@/lib/report/close";
import { lockAndSend, resend, sendTest, type CloseResult } from "@/lib/report/close-month";
import { prismaCloseDeps, prismaFileDeps } from "@/lib/report/close-store";
import { fileMonths, monthRange } from "@/lib/report/file-months";
import { buildLiveReport } from "@/lib/report/load";

// Lock & send, Re-send and Send test report. Each re-checks membership (ADMIN or higher), readiness and eligibility itself (a form post can be replayed
// without the page), takes a per-month lock so a double tap can't send twice, and ends with a redirect and a one-line message.

const PERSONAL_REFUSAL = "A personal account is in the app and as CSV only: nothing is locked or sent.";
// every tenant but the shop writes to a workbook of its own name, and can't be sent without one
const noWorkbook = (b: Tenant) => !b.workbookName && b.slug !== SHOP_SLUG;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const month = (f: FormData, reports: string) => {
  const m = String(f.get("month") ?? "");
  if (!MONTH.test(m)) redirect(reports);
  return m;
};

async function run(slug: string, formData: FormData, name: string, fn: (ctx: { db: TenantDb; deps: ReturnType<typeof prismaCloseDeps>; m: string; business: Tenant; email: string | null }) => Promise<CloseResult>, done: string, back?: (m: string) => string): Promise<never> {
  const { business, scope, member: { actor, email } } = await requireTenant(slug, "ADMIN");
  const reports = tenantPath(business.slug, "/reports");
  if (business.type === "PERSONAL") redirect(withMessage(reports, "error", PERSONAL_REFUSAL));
  const m = month(formData, reports);
  const target = back ? back(m) : `${reports}/${m}`;
  if (!(await classificationIsReady(scope.db, business.id))) redirect(withMessage(target, "error", "Transactions haven't been categorized yet."));
  if (!(await claimLock(business.id, `${name}:${m}`, "10 minutes"))) redirect(withMessage(target, "error", "That is already running. Give it a minute."));
  let result: CloseResult;
  try {
    result = await fn({ db: scope.db, deps: prismaCloseDeps(scope, business, actor), m, business, email });
  } finally {
    await releaseLock(business.id, `${name}:${m}`);
  }
  revalidatePath(reports, "layout");
  if (!result.ok) redirect(withMessage(`${reports}/${m}`, "error", result.message));
  redirect(withMessage(`${reports}/${m}`, "notice", done));
}

export async function lockAndSendAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, "lock-send", async ({ db, deps, m, business }) => {
    // the confirm step shows the warnings: the post must say they were read, whenever there are any
    const snap = await deps.getSnapshot(m);
    if (snap?.status !== "LOCKED") {
      const elig = lockEligibility(m, new Date(), business.timezone);
      if (!elig.ok) return { ok: false, code: "not_eligible", message: elig.reason };
      // before locking: a locked month that has nobody to go to would just sit there unsent
      if (!business.reportRecipients.length) return { ok: false, code: "blocked", message: "No report recipients are set for this business." };
      if (noWorkbook(business)) return { ok: false, code: "blocked", message: "No report workbook name is set for this business (Settings)." };
      const report = await buildLiveReport(db, business, m);
      if (report.warnings.length && formData.get("ack") !== "1") return { ok: false, code: "blocked", message: "Tick the box to say you've read the warnings, then lock." };
    }
    return lockAndSend(deps, m, { actor: "admin" });
  }, "Locked and sent.");
}

export async function resendAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, "resend", ({ deps, m }) => resend(deps, m), "Sent again.");
}

export async function sendTestAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, "send-test", ({ deps, m, email }) => sendTest(deps, m, email), "Test report sent to you (marked TEST). Nothing was locked.");
}

/**
 * One-time "Lock & file past months": lock a range of past months and write their tabs and YTD rows to the real workbook, with NO
 * email. All months are checked before any is locked (see src/lib/report/file-months.ts); the form must acknowledge warnings per month.
 */
export async function fileMonthsAction(slug: string, formData: FormData): Promise<void> {
  const { business, scope, member: { actor } } = await requireTenant(slug, "ADMIN");
  const reports = tenantPath(business.slug, "/reports");
  const from = String(formData.get("from") ?? ""), to = String(formData.get("to") ?? "");
  const back = `${reports}/file-past?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  if (business.type === "PERSONAL") redirect(withMessage(reports, "error", PERSONAL_REFUSAL));
  if (noWorkbook(business)) redirect(withMessage(back, "error", "No report workbook name is set for this business (Settings)."));
  const months = monthRange(from, to);
  if (typeof months === "string") redirect(withMessage(`${reports}/file-past`, "error", months));

  if (!(await classificationIsReady(scope.db, business.id))) redirect(withMessage(back, "error", "Transactions haven't been categorized yet."));
  if (!(await claimLock(business.id, "file-past-months", "15 minutes"))) redirect(withMessage(back, "error", "Filing is already running. Give it a minute, then check the Reports list."));

  let result: Awaited<ReturnType<typeof fileMonths>>;
  try {
    const acknowledged = new Set(formData.getAll("ack").map(String));
    result = await fileMonths(prismaFileDeps(scope, business, actor), months, { acknowledged });
  } finally {
    await releaseLock(business.id, "file-past-months");
  }
  revalidatePath(reports, "layout");

  if (!result.ok && result.reason === "problems") redirect(withMessage(back, "error", `Nothing was locked. ${result.problems.map((p) => `${p.month}: ${p.message}`).join(" ")}`));
  const done = result.done.length;
  if (!result.ok) {
    redirect(withMessage(back, "error", `Stopped at ${result.failedAt.month}: ${result.failedAt.message} ${done} month${done === 1 ? "" : "s"} before it ${done === 1 ? "was" : "were"} locked and filed. Run it again to carry on.`));
  }
  const fresh = result.done.filter((d) => d.locked).length;
  redirect(withMessage(reports, "notice", `Locked and filed ${done} month${done === 1 ? "" : "s"} (${fresh} newly locked). No email was sent.`));
}
