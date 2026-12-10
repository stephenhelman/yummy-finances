// Who may open a tenant, and with which role: memberships only. No cookies or redirects here (src/lib/auth.ts adds those),
// so it can be tested against a throwaway database.
import type { MembershipRole, PrismaClient, User } from "@/generated/prisma/client";
import type { Session } from "@/lib/session";
import type { Tenant } from "@/lib/tenant";

const RANK: Record<MembershipRole, number> = { VIEWER: 0, ADMIN: 1, OWNER: 2 };

export type Member = { userId: string | null; email: string | null; actor: string; role: MembershipRole }; // userId is null only under the local login bypass
export type Access =
  | { kind: "signed-out" } // the session no longer stands for anyone
  | { kind: "no-access" } // a real user, with no membership of this tenant
  | { kind: "low-role"; member: Member }
  | { kind: "ok"; member: Member };

export type Who = Pick<Session, "email" | "via" | "uid">;

/** The passcode stands for the platform admin. With none, or more than one, it stands for nobody. */
export async function platformAdmin(client: PrismaClient): Promise<User | null> {
  const admins = await client.user.findMany({ where: { isPlatformAdmin: true }, take: 2 });
  return admins.length === 1 ? admins[0] : null;
}

export async function sessionUser(client: PrismaClient, who: Who): Promise<User | null> {
  if (who.via === "passcode") return platformAdmin(client);
  // the id wins; a cookie from before ids is looked up by its address
  return client.user.findUnique({ where: who.uid ? { id: who.uid } : { email: who.email.toLowerCase() } });
}

/** May a sign-in link be sent to, or used by, this address? Only if it is a user's: anything else is silently ignored. */
export async function canSignIn(client: PrismaClient, email: string): Promise<boolean> {
  return !!(await client.user.findUnique({ where: { email: email.trim().toLowerCase() } }));
}

export async function resolveAccess(client: PrismaClient, who: Who, tenant: Pick<Tenant, "id">, minRole: MembershipRole): Promise<Access> {
  const user = await sessionUser(client, who);
  if (!user) return { kind: "signed-out" }; // no such user, or a passcode with no single platform admin to stand for
  // being platform admin counts for nothing here: only a membership does
  const membership = await client.membership.findUnique({ where: { userId_businessId: { userId: user.id, businessId: tenant.id } } });
  if (!membership) return { kind: "no-access" };
  const passcode = who.via === "passcode";
  const member: Member = { userId: user.id, email: passcode ? null : user.email, actor: passcode ? "passcode" : user.email, role: membership.role };
  return RANK[member.role] >= RANK[minRole] ? { kind: "ok", member } : { kind: "low-role", member };
}

/** The same session with its user id filled in, or null if there is nothing to add. The expiry does not move. */
export async function upgradedSession(client: PrismaClient, session: Session): Promise<Session | null> {
  if (session.uid) return null;
  const user = await sessionUser(client, session);
  return user ? { ...session, uid: user.id } : null;
}
