"use server";

import { revalidatePath } from "next/cache";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/request-tenant";
import { db } from "@/lib/db";

/** Include/exclude an account from syncing. Marks the choice as the user's so refreshes never undo it. */
export async function setAccountIncluded(slug: string, formData: FormData): Promise<void> {
  const { business } = await requireTenant(slug, "ADMIN");
  const accountId = String(formData.get("accountId") ?? "");
  const included = formData.get("included") === "true";
  const { count } = await db.bankAccount.updateMany({
    where: { id: accountId, businessId: business.id },
    data: { included, includedSetByUser: true },
  });
  if (count !== 1) throw new Error("Account not found");
  revalidatePath(tenantPath(business.slug, "/connections"));
}
