import type { Metadata } from "next";
import { requireSignedIn } from "@/lib/system/auth";
import { OAuthResume } from "./oauth-resume";

export const metadata: Metadata = { title: "Finishing bank connection" };

// Where an OAuth bank sends the user back to. One URL for every tenant: the tenant's slug is in the saved link. Must match PLAID_REDIRECT_URI and be registered in the
// Plaid Dashboard. Signed-out visitors are sent to /login (the session cookie survives the bank redirect).
export default async function PlaidOAuthPage() {
  await requireSignedIn(); // membership of the tenant is checked by the API routes the next step calls
  return (
    <main className="container page">
      <OAuthResume />
    </main>
  );
}
