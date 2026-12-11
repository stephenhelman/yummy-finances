import type { Metadata } from "next";
import { requireSignedIn } from "@/lib/system/auth";
import { OAuthResume } from "./oauth-resume";

export const metadata: Metadata = { title: "Finishing bank connection" };

// Where an OAuth bank sends the user back to (then on to /banks). Must match PLAID_REDIRECT_URI and be registered in the
// Plaid Dashboard. Signed-out visitors are sent to /login (the session cookie survives the bank redirect).
export default async function PlaidOAuthPage() {
  await requireSignedIn(); // the API routes the next step calls act for this person's own banks only
  return (
    <main className="container page">
      <OAuthResume />
    </main>
  );
}
