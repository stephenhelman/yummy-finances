import Link from "next/link";
import { AdminNav } from "@/components/admin-nav";
import { TenantSwitcher } from "@/components/tenant-switcher";
import { mayCreateTenants } from "@/lib/system/create-tenant";
import { userDb } from "@/lib/system/user-db";
import { tenantPath } from "@/lib/paths";
import { requireTenant } from "@/lib/system/request-tenant";
import { currentMonth } from "@/lib/dates";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { classificationIsReady } from "@/lib/review/gate";
import { reviewBadgeCount } from "@/lib/review/queries";
import { queueSince } from "@/lib/review/view";

export default async function TenantLayout({ children, params }: { children: React.ReactNode; params: Promise<{ slug: string }> }) {
  const { business, scope, member } = await requireTenant((await params).slug, "VIEWER");
  // the switcher: this person's memberships, and nothing else (nobody in particular, under the local bypass, has none)
  const [tenants, canCreate] = member.userId
    ? await Promise.all([userDb(member.userId).memberships().then((ms) => ms.map((m) => m.business)), mayCreateTenants(member.userId)])
    : [[{ slug: business.slug, name: business.name }], false];
  // The badge is a convenience: a failure here must never take the page down.
  const reviewCount = await (async () => {
    try {
      return (await classificationIsReady(scope.db, business.id)) ? await reviewBadgeCount(scope.db, business.id, queueSince(currentMonth(new Date(), business.timezone))) : null;
    } catch {
      return null;
    }
  })();
  return (
    <>
      {isDevAuthBypass() ? <div className="dev-banner" role="status">Login is turned off (local development only)</div> : null}
      <header className="app-header">
        <div className="container">
          <div className="app-header-top">
            <TenantSwitcher current={business} tenants={tenants} canCreate={canCreate} />
            <div className="row">
              <Link href="/banks" className="btn btn-ghost btn-sm">My banks</Link>
              <form method="post" action="/api/auth/logout">
                <button type="submit" className="btn btn-ghost btn-sm">Sign out</button>
              </form>
            </div>
          </div>
          <AdminNav base={tenantPath(business.slug)} reviewCount={reviewCount} canManage={member.role !== "VIEWER"} />
        </div>
      </header>
      <main className="container page">{children}</main>
    </>
  );
}
