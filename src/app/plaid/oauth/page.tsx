import type { Metadata } from "next";
import { requireMember } from "@/lib/auth";
import { requestTenant } from "@/lib/request-tenant";
import { OAuthResume } from "./oauth-resume";

export const metadata: Metadata = { title: "Finishing bank connection" };

// Where an OAuth bank sends the user back to. Must match PLAID_REDIRECT_URI and be registered in the
// Plaid Dashboard. Signed-out visitors are sent to /login (the session cookie survives the bank redirect).
export default async function PlaidOAuthPage() {
  await requireMember(await requestTenant(), "ADMIN");
  return (
    <main className="container page">
      <OAuthResume />
    </main>
  );
}
