import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "No access" };

// Where requireMember() sends a signed-in person who isn't allowed. Outside /t/[slug], whose layout would refuse them again. Also where "/" sends someone with no membership.
export default async function NoAccessPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const readOnly = (await searchParams).reason === "role";
  return (
    <main className="login-wrap">
      <div className="wordmark">
        Yummy <span>Finances</span>
      </div>
      <div className="card login-card stack" role="alert">
        <h1>{readOnly ? "Your access is read-only" : "No access"}</h1>
        <p>{readOnly ? "Nothing was changed. Ask the owner if you need to make changes." : "This account can’t open these books. Ask the owner for access."}</p>
        {readOnly ? <Link className="btn btn-primary btn-block" href="/">Back to the dashboard</Link> : null}
        <form method="post" action="/api/auth/logout">
          <button type="submit" className="btn btn-secondary btn-block">Sign out</button>
        </form>
      </div>
    </main>
  );
}
