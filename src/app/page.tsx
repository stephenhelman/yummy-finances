import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireSignedIn } from "@/lib/system/auth";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { homeFor } from "@/lib/system/entry";
import { LAST_TENANT_COOKIE } from "@/lib/system/home";
import { tenantPath } from "@/lib/paths";
import { SHOP_SLUG } from "@/lib/tenant";

export default async function Home() {
  const { userId } = await requireSignedIn();
  if (!userId) redirect(isDevAuthBypass() ? tenantPath(SHOP_SLUG) : "/login"); // no user: only under the local login bypass
  const slug = await homeFor(userId, (await cookies()).get(LAST_TENANT_COOKIE)?.value);
  redirect(slug ? tenantPath(slug) : "/no-access");
}
