// What can be done to a bank login once somebody has been allowed to touch it. `limit` is who that somebody is, as a filter
// on PlaidItem: "has an account in this tenant" for a tenant's pages and syncs (tenant-banks.ts), "is owned by this person"
// for /banks (user-banks.ts). Every query below carries it, so another login's id is as good as no id.
//
// An account's own tenant is NOT changed here: that is a move (move-account.ts), which has its own rules.
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { TenantViolation } from "@/lib/system/tenant-db";

export type ItemUpdate = Omit<Prisma.PlaidItemUncheckedUpdateManyInput, "id" | "businessId" | "ownerUserId">;
/** What Plaid tells us about an account. New accounts always start unassigned and are told apart by their Plaid id. */
export type AccountFields = { name: string; mask: string | null; type: string | null; subtype: string | null; included?: boolean; includedSetByUser?: boolean };
export type NewAccount = AccountFields & { plaidAccountId: string };

export function itemOps(limit: Prisma.PlaidItemWhereInput, mayWrite: boolean, what: string, client: PrismaClient = db) {
  const forWrite = () => {
    if (!mayWrite) throw new TenantViolation(`${what}: this access is read-only`);
  };
  const mine = (id: string): Prisma.PlaidItemWhereInput => ({ AND: [{ id }, limit] });

  return {
    /** null when the id is not one this access may use (or not in `env`). */
    find: (id: string, env?: string) => client.plaidItem.findFirst({ where: { AND: [mine(id), env ? { environment: env } : {}] } }),

    async update(id: string, data: ItemUpdate): Promise<void> {
      forWrite();
      const { count } = await client.plaidItem.updateMany({ where: mine(id), data });
      if (count !== 1) throw new TenantViolation("That bank connection is not available here");
    },

    /** Every account of the login, whichever tenant each is in: the login is synced as a whole. */
    accounts: (itemId: string) => client.bankAccount.findMany({ where: { plaidItemId: itemId, plaidItem: limit }, orderBy: { createdAt: "asc" } }),

    async addAccount(itemId: string, account: NewAccount) {
      forWrite();
      if (!(await client.plaidItem.findFirst({ where: mine(itemId), select: { id: true } }))) throw new TenantViolation("That bank connection is not available here");
      return client.bankAccount.create({ data: { ...account, plaidItemId: itemId, businessId: null } });
    },

    async updateAccount(itemId: string, accountId: string, fields: AccountFields): Promise<void> {
      forWrite();
      const { count } = await client.bankAccount.updateMany({ where: { id: accountId, plaidItemId: itemId, plaidItem: limit }, data: fields });
      if (count !== 1) throw new TenantViolation("That bank account is not available here");
    },
  };
}

/** The part of tenantBanks / userBanks that the Plaid code needs: enough to check, refresh and sync one login. */
export type BankAccess = ReturnType<typeof itemOps>;
