import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireSignedIn } from "@/lib/auth";
import { db } from "@/lib/db";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { homeTenantSlug, LAST_TENANT_COOKIE } from "@/lib/home";
import { tenantPath } from "@/lib/paths";
import { SHOP_SLUG } from "@/lib/tenant";

export default async function Home() {
  const { userId } = await requireSignedIn();
  if (!userId) redirect(isDevAuthBypass() ? tenantPath(SHOP_SLUG) : "/login"); // no user: only under the local login bypass
  const slug = await homeTenantSlug(db, userId, (await cookies()).get(LAST_TENANT_COOKIE)?.value);
  redirect(slug ? tenantPath(slug) : "/no-access");
}
