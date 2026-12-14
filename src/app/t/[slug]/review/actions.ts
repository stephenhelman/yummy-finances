"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { classificationIsReady, safeReturnTo, withMessage } from "@/lib/review/gate";
import { prismaClassifyStore } from "@/lib/review/prisma-store";
import { classifyManually, undoLast } from "@/lib/review/service";

// Both actions re-check membership (ADMIN or higher) and classification readiness themselves (a form post can be replayed without the page).
// They finish with a redirect so the page re-renders with the next card and a one-line message.

async function context(slug: string) {
  const { business, scope, member: { actor } } = await requireTenant(slug, "ADMIN");
  return { base: tenantPath(business.slug), store: prismaClassifyStore(scope.db, business.id, actor, business.incomeSource), ready: await classificationIsReady(scope.db, business.id) };
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export async function classifyAction(slug: string, formData: FormData): Promise<void> {
  const { base, store, ready } = await context(slug);
  const back = safeReturnTo(formData.get("returnTo"), base, `${base}/review`);
  if (!ready) redirect(withMessage(back, "error", "Transactions haven't been categorized yet."));

  let choice = String(formData.get("choice") ?? "");
  if (choice === "more:category") {
    const id = String(formData.get("category") ?? "");
    if (!id) redirect(withMessage(back, "error", "Pick a category first."));
    choice = `cat:${id}`;
  }
  const res = await classifyManually(store, { txnId: String(formData.get("txnId") ?? ""), value: choice, always: formData.get("always") === "1" });
  revalidatePath(base, "layout");
  if (!res.ok) redirect(withMessage(back, "error", res.error));
  const extra = res.rulesSaved ? ` Rule saved; ${plural(res.reapplied?.changed ?? 0, "other transaction")} updated.` : "";
  redirect(withMessage(back, "notice", `Saved.${extra}`));
}

export async function undoAction(slug: string, formData: FormData): Promise<void> {
  const { base, store, ready } = await context(slug);
  const back = safeReturnTo(formData.get("returnTo"), base, `${base}/review`);
  if (!ready) redirect(withMessage(back, "error", "Transactions haven't been categorized yet."));
  const res = await undoLast(store);
  revalidatePath(base, "layout");
  if (!res.ok) redirect(withMessage(back, "error", res.error));
  redirect(withMessage(back, "notice", res.reapplied ? `Undone. ${plural(res.reapplied.changed, "other transaction")} restored.` : "Undone."));
}
