"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { saveCloverConnector, testCloverConnector, type ConnectorResult } from "@/lib/clover/connector-settings";
import { tenantPath } from "@/lib/paths";
import { classificationIsReady, withMessage } from "@/lib/review/gate";
import { prismaClassifyStore } from "@/lib/review/prisma-store";
import { applyRules } from "@/lib/rules/apply";
import { requireTenant } from "@/lib/system/request-tenant";
import type { SettingsPatch } from "@/lib/system/tenant-settings";
import type { MembershipRole } from "@/generated/prisma/client";

// Every action here asks for ADMIN again and takes the tenant from the bound slug; what is allowed for this tenant's type,
// and for this person's role, is decided by scope.settings and scope.members.

const text = (f: FormData, k: string) => String(f.get(k) ?? "");

export async function saveSettingsAction(slug: string, formData: FormData): Promise<void> {
  const { business, scope, member: { actor } } = await requireTenant(slug, "ADMIN");
  const base = tenantPath(business.slug);
  const back = `${base}/settings`;
  // one card is one form: only its own fields go into the patch
  const section = text(formData, "section");
  const patch: SettingsPatch =
    section === "general" ? { name: text(formData, "name"), incomeSource: text(formData, "incomeSource"), ...(formData.has("timezone") ? { timezone: text(formData, "timezone") } : {}) }
    : section === "reports" ? { recipients: text(formData, "recipients"), workbookName: text(formData, "workbookName"), autoSend: formData.get("autoSend") === "1" }
    : section === "tax" ? { salesTaxInRevenue: formData.get("salesTaxInRevenue") === "1", salesTaxExpectedRate: text(formData, "expected"), salesTaxWarnRate: text(formData, "warn") }
    : {};
  const result = await scope.settings.update(patch, actor);
  if (!result.ok) redirect(withMessage(back, "error", result.error));
  if (result.changed.includes("incomeSource") && (await classificationIsReady(scope.db, business.id))) {
    const source = (await scope.settings.get()).incomeSource;
    await applyRules(prismaClassifyStore(scope.db, business.id, actor, source), { all: true });
  }
  revalidatePath(base, "layout");
  redirect(withMessage(back, "notice", result.changed.length ? "Saved." : "Nothing changed."));
}

export async function memberAction(slug: string, formData: FormData): Promise<void> {
  const { business, scope, member: { actor, userId } } = await requireTenant(slug, "ADMIN");
  const base = tenantPath(business.slug);
  const back = `${base}/settings`;
  const op = text(formData, "op");
  const id = text(formData, "id");
  const role = text(formData, "role") as MembershipRole;
  const self = op !== "add" && (await scope.members.list()).some((m) => m.id === id && m.userId === userId);
  const result = op === "add" ? await scope.members.add(text(formData, "email"), role, actor) : op === "remove" ? await scope.members.remove(id, actor) : await scope.members.setRole(id, role, actor);
  if (!result.ok) redirect(withMessage(back, "error", result.error));
  revalidatePath(base, "layout");
  // having given up your own access to this page, go where you still can
  if (self && op === "remove") redirect("/");
  if (self && role === "VIEWER") redirect(base);
  redirect(withMessage(back, "notice", op === "add" ? "Added. They can sign in with that address." : op === "remove" ? "Removed." : "Role changed."));
}

export type CloverState = ConnectorResult | null;

/** Stays on the page (no redirect), so a pasted token isn't lost between testing and saving. */
export async function cloverAction(slug: string, _previous: CloverState, formData: FormData): Promise<CloverState> {
  const { business, scope, member: { actor } } = await requireTenant(slug, "ADMIN");
  if (business.incomeSource !== "POS") return { ok: false, message: "Only point-of-sale income uses Clover." };
  const input = { merchantId: text(formData, "merchantId"), token: text(formData, "token") };
  if (formData.get("intent") !== "save") return testCloverConnector(scope.db, business.id, input);
  const result = await saveCloverConnector(scope.db, business.id, input, actor);
  if (result.ok) revalidatePath(tenantPath(business.slug), "layout");
  return result;
}
