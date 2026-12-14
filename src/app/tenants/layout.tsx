import Link from "next/link";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { requireSignedIn } from "@/lib/system/auth";

// Pages about tenants themselves (creating one). Not under a business.
export default async function TenantsLayout({ children }: { children: React.ReactNode }) {
  await requireSignedIn();
  return (
    <>
      {isDevAuthBypass() ? <div className="dev-banner" role="status">Login is turned off (local development only)</div> : null}
      <header className="app-header">
        <div className="container">
          <div className="app-header-top">
            <div className="app-title">
              <small>Yummy Finances</small>
              New books
            </div>
            <form method="post" action="/api/auth/logout">
              <button type="submit" className="btn btn-ghost btn-sm">Sign out</button>
            </form>
          </div>
          <nav className="nav" aria-label="Main">
            <Link href="/">Back to my business</Link>
          </nav>
        </div>
      </header>
      <main className="container page">{children}</main>
    </>
  );
}
