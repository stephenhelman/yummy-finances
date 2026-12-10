// Who may open a tenant, and with which role. No cookies or redirects here (src/lib/auth.ts adds those), so it can be tested
// against a throwaway database.
//
// ONE release of fallback: until both bootstrap users exist, an address in ADMIN_USER_EMAILS with no User row (and a passcode
// session while there is no platform admin) gets the shop as before, and the use is written to the audit log.
import type { MembershipRole, PrismaClient, User } from "@/generated/prisma/client";
import type { Session } from "@/lib/session";
import { SHOP_SLUG, findShopTenant, type Tenant } from "@/lib/tenant";

export const FALLBACK_ACTION = "auth.fallback_used";
const FALLBACK_LOG_EVERY_MS = 60 * 60 * 1000; // a page view checks access several times: one row per person per hour

const RANK: Record<MembershipRole, number> = { VIEWER: 0, ADMIN: 1, OWNER: 2 };

export type Member = { userId: string | null; email: string | null; actor: string; role: MembershipRole; fallback: boolean };
export type Access =
  | { kind: "signed-out" } // the session no longer stands for anyone
  | { kind: "no-access" } // a real user, with no membership of this tenant
  | { kind: "low-role"; member: Member }
  | { kind: "ok"; member: Member };

export type Who = Pick<Session, "email" | "via" | "uid">;

/** Both bootstrap users exist: from then on only memberships count. */
export async function bootstrapComplete(client: PrismaClient): Promise<boolean> {
  const shop = await findShopTenant(client);
  if (!shop) return false;
  const [admins, owners] = await Promise.all([
    client.user.count({ where: { isPlatformAdmin: true } }),
    client.membership.count({ where: { businessId: shop.id, role: "OWNER" } }),
  ]);
  return admins > 0 && owners > 0;
}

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

/** May a sign-in link be sent to, or used by, this address? `allowed` is the ADMIN_USER_EMAILS list. */
export async function canSignIn(client: PrismaClient, email: string, allowed: readonly string[]): Promise<boolean> {
  const address = email.trim().toLowerCase();
  if (await client.user.findUnique({ where: { email: address } })) return true;
  return allowed.includes(address) && !(await bootstrapComplete(client));
}

async function recordFallback(client: PrismaClient, businessId: string, actor: string): Promise<void> {
  const recent = await client.auditLog.findFirst({
    where: { businessId, action: FALLBACK_ACTION, actor, createdAt: { gt: new Date(Date.now() - FALLBACK_LOG_EVERY_MS) } },
    select: { id: true },
  });
  if (!recent) await client.auditLog.create({ data: { businessId, actor, action: FALLBACK_ACTION, entity: "auth" } });
}

export async function resolveAccess(client: PrismaClient, who: Who, tenant: Pick<Tenant, "id" | "slug">, minRole: MembershipRole, allowed: readonly string[]): Promise<Access> {
  const passcode = who.via === "passcode";
  const actor = passcode ? "passcode" : who.email.toLowerCase();
  const email = passcode ? null : actor;
  const judge = (member: Member): Access => (RANK[member.role] >= RANK[minRole] ? { kind: "ok", member } : { kind: "low-role", member });

  const user = await sessionUser(client, who);
  if (user) {
    // being platform admin counts for nothing here: only a membership does
    const membership = await client.membership.findUnique({ where: { userId_businessId: { userId: user.id, businessId: tenant.id } } });
    return membership ? judge({ userId: user.id, email: passcode ? null : user.email, actor: passcode ? actor : user.email, role: membership.role, fallback: false }) : { kind: "no-access" };
  }

  if (who.uid && !passcode) return { kind: "signed-out" }; // that user was removed
  const eligible = passcode ? (await client.user.count({ where: { isPlatformAdmin: true } })) === 0 : allowed.includes(actor);
  if (!eligible || tenant.slug !== SHOP_SLUG || (await bootstrapComplete(client))) return { kind: "signed-out" };
  await recordFallback(client, tenant.id, actor);
  return judge({ userId: null, email, actor, role: "OWNER", fallback: true });
}

/** The same session with its user id filled in, or null if there is nothing to add. The expiry does not move. */
export async function upgradedSession(client: PrismaClient, session: Session): Promise<Session | null> {
  if (session.uid) return null;
  const user = await sessionUser(client, session);
  return user ? { ...session, uid: user.id } : null;
}
