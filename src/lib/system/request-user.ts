// The person a /banks request is about comes from their session, never from the request. `banks` is the only database access it
// gets: their own bank logins. Like request-tenant.ts, but for what belongs to a person rather than a tenant.
import { requireSignedIn, type SignedIn } from "@/lib/system/auth";
import { userBanks, type UserBanks } from "@/lib/system/user-banks";
import { userDb } from "@/lib/system/user-db";

export type RequestUser = { banks: UserBanks; who: SignedIn & { userId: string }; tenants: () => ReturnType<ReturnType<typeof userDb>["memberships"]> };

/** For /banks pages and actions. Signed out goes to /login; null = signed in as nobody in particular (local login bypass, no platform admin). */
export async function requireUser(): Promise<RequestUser | null> {
  const who = await requireSignedIn();
  if (!who.userId) return null;
  return { banks: userBanks(who.userId), who: { ...who, userId: who.userId }, tenants: () => userDb(who.userId!).memberships() };
}

/** The same for an API route: a Response instead of null. */
export async function requireUserApi(): Promise<RequestUser | Response> {
  return (await requireUser()) ?? Response.json({ error: "no_user" }, { status: 403 });
}
