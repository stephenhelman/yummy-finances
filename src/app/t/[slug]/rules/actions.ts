"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { classificationIsReady, safeReturnTo, withMessage } from "@/lib/review/gate";
import { prismaClassifyStore } from "@/lib/review/prisma-store";
import { changeRule, confirmRule, labelRecipient, setRuleActive, type RuleOutcome } from "@/lib/review/service";
import type { RecipientLabel } from "@/lib/rules/zelle";

async function run(slug: string, formData: FormData, fn: (store: ReturnType<typeof prismaClassifyStore>) => Promise<RuleOutcome>, done: string): Promise<never> {
  const { business, scope, member: { actor } } = await requireTenant(slug, "ADMIN");
  const base = tenantPath(business.slug);
  const back = safeReturnTo(formData.get("returnTo"), base, `${base}/rules`);
  if (!(await classificationIsReady(scope.db, business.id))) redirect(withMessage(back, "error", "Transactions haven't been categorized yet."));
  const res = await fn(prismaClassifyStore(scope.db, business.id, actor, business.incomeSource));
  revalidatePath(base, "layout");
  if (!res.ok) redirect(withMessage(back, "error", res.error));
  const n = res.reapplied.changed;
  redirect(withMessage(back, "notice", `${done} ${n} transaction${n === 1 ? "" : "s"} changed.`));
}

const text = (f: FormData, k: string) => String(f.get(k) ?? "");

export async function confirmRuleAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (s) => confirmRule(s, text(formData, "ruleId")), "Confirmed.");
}

export async function changeRuleAction(slug: string, formData: FormData): Promise<void> {
  let value = text(formData, "choice");
  if (value === "more:category") value = `cat:${text(formData, "category")}`;
  await run(slug, formData, (s) => changeRule(s, text(formData, "ruleId"), value), "Saved.");
}

export async function setRuleActiveAction(slug: string, formData: FormData): Promise<void> {
  const active = text(formData, "active") === "1";
  await run(slug, formData, (s) => setRuleActive(s, text(formData, "ruleId"), active), active ? "Turned on." : "Turned off.");
}

const LABELS = new Set<RecipientLabel>(["STAFF", "FAMILY", "VENDOR", "OTHER"]);

export async function labelRecipientAction(slug: string, formData: FormData): Promise<void> {
  const { business } = await requireTenant(slug, "ADMIN");
  const base = tenantPath(business.slug);
  const label = text(formData, "label") as RecipientLabel;
  if (!LABELS.has(label)) redirect(withMessage(safeReturnTo(formData.get("returnTo"), base, `${base}/rules?tab=people`), "error", "Unknown label."));
  await run(slug, formData, (s) => labelRecipient(s, { name: text(formData, "name"), label, vendorCategoryId: text(formData, "category") || undefined }), "Labeled.");
}
