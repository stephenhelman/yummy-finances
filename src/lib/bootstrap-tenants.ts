import type { MembershipRole, PrismaClient } from "@/generated/prisma/client";
import { findShopTenant } from "@/lib/tenant";

// Creates the first two users, their memberships of the shop, and the ownership of the shop's bank Items.
// Safe to run again: whatever already matches is left alone. Anything that exists and DIFFERS (a role, the platform admin
// flag, an Item's owner) is only counted under `wouldChange`, unless `force` is true. Returns counts, never emails or ids.

export type BootstrapInput = { platformAdminEmail: string; ownerEmail: string; force: boolean };
export type Tally = { created: number; updated: number; unchanged: number; wouldChange: number };
export type BootstrapReport = { force: boolean; users: Tally; memberships: Tally; plaidItems: Tally };

/** A refusal. Nothing was written, and the message never contains an address. */
export class BootstrapRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BootstrapRefused";
  }
}

export function parseBootstrapInput(body: unknown): BootstrapInput {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const email = (field: string) => {
    const v = b[field];
    if (typeof v !== "string" || !v.trim()) throw new BootstrapRefused(`${field} is required`);
    return v.trim().toLowerCase();
  };
  if (b.force !== undefined && typeof b.force !== "boolean") throw new BootstrapRefused("force must be true or false");
  const input = { platformAdminEmail: email("platformAdminEmail"), ownerEmail: email("ownerEmail"), force: b.force === true };
  if (input.platformAdminEmail === input.ownerEmail) throw new BootstrapRefused("platformAdminEmail and ownerEmail must be different people");
  return input;
}

const tally = (): Tally => ({ created: 0, updated: 0, unchanged: 0, wouldChange: 0 });

/** `allowed` is the lowercased ADMIN_USER_EMAILS allowlist. */
export async function bootstrapTenants(client: PrismaClient, body: unknown, opts: { allowed: readonly string[]; actor: string }): Promise<BootstrapReport> {
  const input = parseBootstrapInput(body);
  for (const field of ["platformAdminEmail", "ownerEmail"] as const) {
    if (!opts.allowed.includes(input[field])) throw new BootstrapRefused(`${field} is not in ADMIN_USER_EMAILS`);
  }
  const { force } = input;

  return client.$transaction(
    async (tx) => {
      const shop = await findShopTenant(tx);
      if (!shop) throw new BootstrapRefused('there is no "shop" tenant: apply the migrations (and seed a new database) first');

      const report: BootstrapReport = { force, users: tally(), memberships: tally(), plaidItems: tally() };
      const audit = (action: string, entity: string, entityId: string, payload: Record<string, string | boolean | null>) =>
        tx.auditLog.create({ data: { businessId: shop.id, actor: opts.actor, action, entity, entityId, payload } });

      const user = async (email: string, isPlatformAdmin: boolean) => {
        const found = await tx.user.findUnique({ where: { email } });
        if (!found) {
          const made = await tx.user.create({ data: { email, isPlatformAdmin } });
          await audit("user.create", "User", made.id, { isPlatformAdmin });
          report.users.created++;
          return made.id;
        }
        if (found.isPlatformAdmin === isPlatformAdmin) report.users.unchanged++;
        else if (!force) report.users.wouldChange++;
        else {
          await tx.user.update({ where: { id: found.id }, data: { isPlatformAdmin } });
          await audit("user.platformAdmin", "User", found.id, { from: found.isPlatformAdmin, to: isPlatformAdmin, force });
          report.users.updated++;
        }
        return found.id;
      };

      const membership = async (userId: string, role: MembershipRole) => {
        const found = await tx.membership.findUnique({ where: { userId_businessId: { userId, businessId: shop.id } } });
        if (!found) {
          const made = await tx.membership.create({ data: { userId, businessId: shop.id, role } });
          await audit("membership.create", "Membership", made.id, { userId, role });
          report.memberships.created++;
        } else if (found.role === role) report.memberships.unchanged++;
        else if (!force) report.memberships.wouldChange++;
        else {
          await tx.membership.update({ where: { id: found.id }, data: { role } });
          await audit("membership.role", "Membership", found.id, { userId, from: found.role, to: role, force });
          report.memberships.updated++;
        }
      };

      const adminId = await user(input.platformAdminEmail, true);
      const ownerId = await user(input.ownerEmail, false);
      await membership(ownerId, "OWNER");
      await membership(adminId, "ADMIN");

      const items = await tx.plaidItem.findMany({ where: { businessId: shop.id }, select: { id: true, ownerUserId: true }, orderBy: { createdAt: "asc" } });
      for (const item of items) {
        if (item.ownerUserId === ownerId) report.plaidItems.unchanged++;
        else if (item.ownerUserId && !force) report.plaidItems.wouldChange++;
        else {
          await tx.plaidItem.update({ where: { id: item.id }, data: { ownerUserId: ownerId } });
          await audit("plaidItem.owner", "PlaidItem", item.id, { from: item.ownerUserId, to: ownerId, force });
          report.plaidItems.updated++;
        }
      }
      return report;
    },
    { timeout: 30_000 },
  );
}
