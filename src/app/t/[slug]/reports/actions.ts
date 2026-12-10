"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { safeReturnTo, withMessage } from "@/lib/review/gate";

/** How sales tax is shown. Only affects reports that aren't locked: locked snapshots are never rewritten. */
export async function setSalesTaxInRevenueAction(slug: string, formData: FormData): Promise<void> {
  const { business, scope, member: { actor } } = await requireTenant(slug, "ADMIN");
  const base = tenantPath(business.slug);
  const back = safeReturnTo(formData.get("returnTo"), base, `${base}/reports`);
  const value = formData.get("value") === "1";
  await scope.settings.setSalesTaxInRevenue(value, actor);
  revalidatePath(base, "layout");
  redirect(withMessage(back, "notice", value ? "Sales tax is now included in revenue." : "Sales tax is now left out of revenue."));
}
