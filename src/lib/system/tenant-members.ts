// Who belongs to one tenant: their addresses (to send them its mail), and adding, changing and removing memberships.
// Membership is deliberately not on the tenant client (it says who may open a tenant), so this is the only way a tenant's
// code reaches it. Changing needs OWNER or ADMIN, only an OWNER touches an owner, and a tenant always keeps one.
import { Prisma, type MembershipRole, type PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { TenantViolation, type TenantContext } from "@/lib/system/tenant-db";
import { isEmail } from "@/lib/tenants/input";

export const ROLES: readonly MembershipRole[] = ["OWNER", "ADMIN", "VIEWER"];
export type MemberResult = { ok: true } | { ok: false; error: string };
const fail = (error: string): MemberResult => ({ ok: false, error });
class Refused extends Error {}

export function tenantMembers(ctx: TenantContext, client: PrismaClient = db) {
  const { businessId, role } = ctx;
  if (typeof businessId !== "string" || !businessId) throw new TenantViolation("tenantMembers needs a businessId");

  /** One change at a time sees the owners it leaves behind (serializable: two owners can't remove each other at once). */
  async function change(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<MemberResult> {
    if (role !== "OWNER" && role !== "ADMIN") throw new TenantViolation("members: this access is read-only");
    try {
      await client.$transaction(
        async (tx) => {
          await fn(tx);
          if (!(await tx.membership.count({ where: { businessId, role: "OWNER" } }))) throw new Refused("There has to be at least one owner. Make someone else an owner first.");
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
      return { ok: true };
    } catch (e) {
      if (e instanceof Refused) return fail(e.message);
      if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2034" || e.code === "P2002")) return fail("Someone else changed the members at the same moment. Try again.");
      throw e;
    }
  }

  const ownerOnly = (roles: MembershipRole[]) => {
    if (roles.includes("OWNER") && role !== "OWNER") throw new Refused("Only an owner can add, change or remove an owner.");
  };
  const audit = (tx: Prisma.TransactionClient, actor: string, action: string, entityId: string, payload: Record<string, string>) =>
    tx.auditLog.create({ data: { businessId, actor, action, entity: "Membership", entityId, payload } });
  const find = async (tx: Prisma.TransactionClient, id: string) => {
    const m = await tx.membership.findFirst({ where: { id, businessId } });
    if (!m) throw new Refused("That member wasn't found.");
    return m;
  };

  return {
    async emails(roles: readonly MembershipRole[]): Promise<string[]> {
      const rows = await client.membership.findMany({ where: { businessId, role: { in: [...roles] } }, select: { user: { select: { email: true } } }, orderBy: { createdAt: "asc" } });
      return [...new Set(rows.map((r) => r.user.email))];
    },

    list: () =>
      client.membership.findMany({ where: { businessId }, select: { id: true, role: true, userId: true, user: { select: { email: true, name: true } } }, orderBy: { createdAt: "asc" } }),

    /** Adds by email, creating the user if there is none. That address can then sign in. */
    add(rawEmail: string, newRole: MembershipRole, actor: string): Promise<MemberResult> {
      const email = rawEmail.trim().toLowerCase();
      if (!isEmail(email)) return Promise.resolve(fail("Type an email address."));
      if (!ROLES.includes(newRole)) return Promise.resolve(fail("Choose a role."));
      return change(async (tx) => {
        ownerOnly([newRole]);
        const user = (await tx.user.findUnique({ where: { email } })) ?? (await tx.user.create({ data: { email } }));
        if (await tx.membership.findFirst({ where: { businessId, userId: user.id } })) throw new Refused("They are already a member.");
        const m = await tx.membership.create({ data: { businessId, userId: user.id, role: newRole } });
        await audit(tx, actor, "membership.create", m.id, { userId: user.id, role: newRole });
      });
    },

    setRole(id: string, newRole: MembershipRole, actor: string): Promise<MemberResult> {
      if (!ROLES.includes(newRole)) return Promise.resolve(fail("Choose a role."));
      return change(async (tx) => {
        const m = await find(tx, id);
        ownerOnly([m.role, newRole]);
        if (m.role === newRole) return;
        await tx.membership.update({ where: { id: m.id }, data: { role: newRole } });
        await audit(tx, actor, "membership.role", m.id, { userId: m.userId, from: m.role, to: newRole });
      });
    },

    remove(id: string, actor: string): Promise<MemberResult> {
      return change(async (tx) => {
        const m = await find(tx, id);
        ownerOnly([m.role]);
        await tx.membership.delete({ where: { id: m.id } });
        await audit(tx, actor, "membership.remove", m.id, { userId: m.userId, role: m.role });
      });
    },
  };
}

export type TenantMembers = ReturnType<typeof tenantMembers>;
