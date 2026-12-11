import Link from "next/link";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { requireSignedIn } from "@/lib/system/auth";

// My banks: the signed-in person's own bank logins. Not under a business: each account is assigned to one from here.
export default async function BanksLayout({ children }: { children: React.ReactNode }) {
  await requireSignedIn();
  return (
    <>
      {isDevAuthBypass() ? <div className="dev-banner" role="status">Login is turned off (local development only)</div> : null}
      <header className="app-header">
        <div className="container">
          <div className="app-header-top">
            <div className="app-title">
              <small>Yummy Finances</small>
              My banks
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
