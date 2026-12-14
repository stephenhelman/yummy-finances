// One person's bank logins and statement-only accounts, for /banks. Only their owner sees or changes them, and everything here
// is limited by that person's id. Moving an account to another tenant is move-account.ts.
import type { PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { itemOps, type NewAccount } from "@/lib/system/bank-items";

type Described = { name: string; mask: string | null; type: string | null };
const same = (a: Described, b: Described) => a.name === b.name && (a.mask ?? "") === (b.mask ?? "") && (a.type ?? "") === (b.type ?? "");

export function userBanks(userId: string, client: PrismaClient = db) {
  // an empty id would drop the filter altogether: Prisma ignores `undefined`
  if (typeof userId !== "string" || !userId) throw new Error("userBanks needs a userId");
  const limit = { ownerUserId: userId };

  return {
    userId,
    ...itemOps(limit, true, "bank connections", client),
    list: (env?: string) => client.plaidItem.findMany({ where: { ...limit, environment: env }, orderBy: { createdAt: "asc" } }),
    /** This person's accounts that have no bank login: filled from uploaded statements. They belong to no Plaid environment. */
    statementAccounts: () =>
      client.bankAccount.findMany({ where: { ...limit, plaidItemId: null }, orderBy: [{ institutionName: "asc" }, { name: "asc" }], include: { business: { select: { id: true, slug: true, name: true } } } }),
    /** Every account of each login, with the tenant it is in. */
    listWithAccounts: (env: string) =>
      client.plaidItem.findMany({
        where: { ...limit, environment: env },
        orderBy: { createdAt: "asc" },
        include: { accounts: { orderBy: { name: "asc" }, include: { business: { select: { id: true, slug: true, name: true } } } } },
      }),
    listOtherEnvironments: (env: string) => client.plaidItem.findMany({ where: { ...limit, environment: { not: env } }, select: { environment: true, institutionName: true } }),

    /**
     * The login of this person at this bank (same environment) that already has one of these accounts (name, mask and type),
     * which means this is the same login again. A second, different login at the same bank has none of them.
     */
    async findSameLogin(environment: string, institutionId: string, accounts: readonly Described[]) {
      const items = await client.plaidItem.findMany({
        where: { ...limit, environment, OR: [{ institutionId }, { institutionId: null }] },
        select: { id: true, institutionName: true, accounts: { select: { name: true, mask: true, type: true } } },
      });
      return items.find((i) => i.accounts.some((have) => accounts.some((a) => same(a, have)))) ?? null;
    },

    /** The login and its accounts, unassigned, in one transaction. */
    async createWithAccounts(item: { plaidItemId: string; environment: string; accessTokenEnc: string; institutionId: string; institutionName: string | null }, accounts: readonly NewAccount[]) {
      return client.$transaction(async (tx) => {
        const created = await tx.plaidItem.create({ data: { ...item, ownerUserId: userId, status: "OK" } });
        await tx.bankAccount.createMany({ data: accounts.map((a) => ({ ...a, plaidItemId: created.id, businessId: null })) });
        return created;
      });
    },
  };
}

export type UserBanks = ReturnType<typeof userBanks>;
