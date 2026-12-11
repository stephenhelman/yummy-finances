// One tenant's bank connections. PlaidItem is deliberately not on the tenant client (a bank login belongs to a person), but a
// tenant's pages and syncs need the banks attached to that tenant: this is the only way they reach them. Every query is
// limited to the tenant, and writes need OWNER or ADMIN.
import type { MembershipRole, PrismaClient, Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { TenantViolation, type TenantContext } from "@/lib/system/tenant-db";

type ItemData = Omit<Prisma.PlaidItemUncheckedUpdateManyInput, "id" | "businessId">;
type NewItem = Omit<Prisma.PlaidItemUncheckedCreateInput, "businessId">;
type NewAccount = Omit<Prisma.BankAccountCreateManyInput, "businessId" | "plaidItemId">;

const canWrite = (role: MembershipRole) => role === "OWNER" || role === "ADMIN";

export function tenantBanks(ctx: TenantContext, client: PrismaClient = db) {
  const { businessId, role } = ctx;
  if (typeof businessId !== "string" || !businessId) throw new TenantViolation("tenantBanks needs a businessId");
  const forWrite = () => {
    if (!canWrite(role)) throw new TenantViolation("bank connections: this access is read-only");
  };

  return {
    /** Oldest first. Without `env`, every Plaid environment. */
    list: (env?: string) => client.plaidItem.findMany({ where: { businessId, environment: env }, orderBy: { createdAt: "asc" } }),
    listWithAccounts: (env: string) =>
      client.plaidItem.findMany({ where: { businessId, environment: env }, orderBy: { createdAt: "asc" }, include: { accounts: { where: { businessId }, orderBy: { name: "asc" } } } }),
    listOtherEnvironments: (env: string) => client.plaidItem.findMany({ where: { businessId, environment: { not: env } }, select: { environment: true, institutionName: true } }),
    /** null when the id is not this tenant's (or not in `env`). */
    find: (id: string, env?: string) => client.plaidItem.findFirst({ where: { id, businessId, environment: env } }),
    findByInstitution: (environment: string, institutionId: string) =>
      client.plaidItem.findUnique({ where: { businessId_environment_institutionId: { businessId, environment, institutionId } }, select: { id: true, institutionName: true } }),

    async update(id: string, data: ItemData): Promise<void> {
      forWrite();
      const { count } = await client.plaidItem.updateMany({ where: { id, businessId }, data });
      if (count !== 1) throw new TenantViolation("That bank connection is not this tenant's");
    },

    /** The Item and its accounts, in one transaction. */
    async createWithAccounts(item: NewItem, accounts: readonly NewAccount[]) {
      forWrite();
      return client.$transaction(async (tx) => {
        const created = await tx.plaidItem.create({ data: { ...item, businessId } });
        await tx.bankAccount.createMany({ data: accounts.map((a) => ({ ...a, businessId, plaidItemId: created.id })) });
        return created;
      });
    },

    /** Records whose bank login this is, only if nobody is recorded yet: an owner is never replaced here. */
    async claimOwner(id: string, userId: string, actor: string): Promise<void> {
      forWrite();
      await client.$transaction(async (tx) => {
        const { count } = await tx.plaidItem.updateMany({ where: { id, businessId, ownerUserId: null }, data: { ownerUserId: userId } });
        if (count) await tx.auditLog.create({ data: { businessId, actor, action: "plaidItem.owner", entity: "PlaidItem", entityId: id, payload: { from: null, to: userId } } });
      });
    },

    /**
     * Deletes the connection with its accounts, their transactions and their settlements. The tenant foreign keys are
     * ON DELETE RESTRICT, so it goes children first, in one transaction.
     */
    async removeWithHistory(id: string): Promise<void> {
      forWrite();
      await client.$transaction(async (tx) => {
        if (!(await tx.plaidItem.findFirst({ where: { id, businessId }, select: { id: true } }))) throw new TenantViolation("That bank connection is not this tenant's");
        const account = { plaidItemId: id };
        await tx.settlement.deleteMany({ where: { businessId, bankTransaction: { account } } });
        await tx.bankTransaction.deleteMany({ where: { businessId, account } });
        await tx.bankAccount.deleteMany({ where: { businessId, plaidItemId: id } });
        await tx.plaidItem.deleteMany({ where: { id, businessId } });
      });
    },

    /** Deletes the connection row only (its accounts and transactions must be gone first). */
    async remove(id: string): Promise<void> {
      forWrite();
      const { count } = await client.plaidItem.deleteMany({ where: { id, businessId } });
      if (count !== 1) throw new TenantViolation("That bank connection is not this tenant's");
    },
  };
}

export type TenantBanks = ReturnType<typeof tenantBanks>;
