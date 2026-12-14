"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import type { CategoryTreatment } from "@/lib/report/template";
import {
  addCategory, addGroup, archiveCategory, mergeCategories, renameCategory, renameGroup, reorderCategory, reorderGroup, restoreCategory, setQuickPick, setShowWhenZero, moveToGroup,
  type Result,
} from "@/lib/review/category-admin";
import { classificationIsReady, safeReturnTo, withMessage } from "@/lib/review/gate";
import { prismaClassifyStore } from "@/lib/review/prisma-store";
import { applyRules } from "@/lib/rules/apply";
import { KINDS, type Kind } from "@/lib/rules/types";
import type { TenantDb } from "@/lib/system/tenant-db";

const text = (f: FormData, k: string) => String(f.get(k) ?? "");
const TREATMENTS = new Set<string>(["PNL_EXPENSE", "PNL_INCOME", "NON_PL", "PERSONAL"]);

/** Runs one change, optionally re-applies the rules to non-manual rows in open months, and returns to the page with a message. */
async function run(slug: string, formData: FormData, change: (ctx: { db: TenantDb; businessId: string; actor: string }) => Promise<Result<object>>, done: string, reapply: boolean): Promise<never> {
  const { business, scope, member: { actor } } = await requireTenant(slug, "ADMIN");
  const base = tenantPath(business.slug);
  const back = safeReturnTo(formData.get("returnTo"), base, `${base}/rules?tab=categories`);
  const res = await change({ db: scope.db, businessId: business.id, actor });
  if (!res.ok) redirect(withMessage(back, "error", res.error));
  let note = "";
  if (reapply && (await classificationIsReady(scope.db, business.id))) {
    const a = await applyRules(prismaClassifyStore(scope.db, business.id, actor, business.incomeSource), { all: true });
    note = a.changed ? ` ${a.changed} transaction${a.changed === 1 ? "" : "s"} re-sorted.` : "";
  }
  revalidatePath(base, "layout");
  redirect(withMessage(back, "notice", `${done}${note}`));
}

export async function addCategoryAction(slug: string, formData: FormData): Promise<void> {
  const treatment = text(formData, "treatment");
  const kind = text(formData, "nonPlKind");
  const { business } = await requireTenant(slug, "ADMIN");
  if (treatment === "PNL_INCOME" && business.incomeSource === "NONE") redirect(withMessage(tenantPath(business.slug, "/rules?tab=categories"), "error", "This tenant has no income, so it has no income categories."));
  await run(slug, formData, (c) => addCategory(c.db, c.businessId, c.actor, {
    name: text(formData, "name"),
    treatment: (TREATMENTS.has(treatment) ? treatment : "PNL_EXPENSE") as CategoryTreatment,
    nonPlKind: treatment === "NON_PL" && (KINDS as readonly string[]).includes(kind) ? (kind as Kind) : null,
    groupId: text(formData, "groupId") || null,
  }), "Category added.", true);
}

export async function renameCategoryAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => renameCategory(c.db, c.businessId, c.actor, text(formData, "id"), text(formData, "name")), "Renamed.", false);
}
export async function moveCategoryAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => moveToGroup(c.db, c.businessId, c.actor, text(formData, "id"), text(formData, "groupId") || null), "Moved.", false);
}
export async function reorderCategoryAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => reorderCategory(c.db, c.businessId, c.actor, text(formData, "id"), text(formData, "dir") === "up" ? "up" : "down"), "Reordered.", false);
}
export async function showWhenZeroAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => setShowWhenZero(c.db, c.businessId, c.actor, text(formData, "id"), text(formData, "value") === "1"), "Saved.", false);
}
export async function quickPickAction(slug: string, formData: FormData): Promise<void> {
  const op = text(formData, "op");
  await run(slug, formData, (c) => setQuickPick(c.db, c.businessId, c.actor, text(formData, "id"), (["add", "remove", "up", "down"].includes(op) ? op : "add") as "add"), "Quick picks updated.", false);
}
export async function archiveCategoryAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => archiveCategory(c.db, c.businessId, c.actor, text(formData, "id")), "Archived.", true);
}
export async function restoreCategoryAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => restoreCategory(c.db, c.businessId, c.actor, text(formData, "id")), "Restored.", true);
}
export async function mergeCategoryAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, async (c) => {
    const r = await mergeCategories(c.db, c.businessId, c.actor, text(formData, "fromId"), text(formData, "toId"));
    return r;
  }, "Merged.", true);
}
export async function addGroupAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => addGroup(c.db, c.businessId, c.actor, text(formData, "name")), "Group added.", false);
}
export async function renameGroupAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => renameGroup(c.db, c.businessId, c.actor, text(formData, "id"), text(formData, "name")), "Renamed.", false);
}
export async function reorderGroupAction(slug: string, formData: FormData): Promise<void> {
  await run(slug, formData, (c) => reorderGroup(c.db, c.businessId, c.actor, text(formData, "id"), text(formData, "dir") === "up" ? "up" : "down"), "Reordered.", false);
}
