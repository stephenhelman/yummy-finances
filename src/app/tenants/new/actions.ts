"use server";

import { redirect } from "next/navigation";
import { tenantPath } from "@/lib/paths";
import type { IncomeSource } from "@/lib/report/variant";
import { withMessage } from "@/lib/review/gate";
import { createTenant } from "@/lib/system/create-tenant";
import { requireUser } from "@/lib/system/request-user";
import type { TenantType } from "@/lib/tenants/input";

const text = (f: FormData, k: string) => String(f.get(k) ?? "");
const list = (f: FormData, k: string) => f.getAll(k).map(String);

// Who may create, and what may be copied, is decided in create-tenant.ts: a form post can be replayed without the page.
export async function createTenantAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  if (!user) redirect("/");
  const from = text(formData, "from");
  const result = await createTenant(
    user.who.userId,
    user.who.actor,
    {
      name: text(formData, "name"),
      slug: text(formData, "slug"),
      type: text(formData, "type") as TenantType,
      incomeSource: text(formData, "incomeSource") as IncomeSource,
      timezone: text(formData, "timezone"),
    },
    from ? { from, categoryIds: list(formData, "category"), ruleIds: list(formData, "rule"), quickPicks: formData.get("quickPicks") === "1" } : null,
  );
  if (!result.ok) redirect(withMessage(`/tenants/new${from ? `?from=${encodeURIComponent(from)}` : ""}`, "error", result.error));
  redirect(withMessage(tenantPath(result.slug, "/settings"), "notice", from ? `Created, with ${result.categories} categories and ${result.rules} rules copied.` : "Created."));
}
