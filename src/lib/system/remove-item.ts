// Deleting a bank login with everything it holds (its accounts, their transactions and Clover deposit matches): for the
// sandbox scripts and tests. The foreign keys are ON DELETE RESTRICT, so it goes children first, in one transaction. Whatever
// tenants the accounts were in lose those rows: there is no screen for this, deliberately.
import type { PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";

export async function removeItemWithHistory(itemId: string, client: PrismaClient = db): Promise<void> {
  await client.$transaction(async (tx) => {
    const account = { plaidItemId: itemId };
    await tx.settlement.deleteMany({ where: { bankTransaction: { account } } });
    await tx.bankTransaction.deleteMany({ where: { account } });
    await tx.bankAccount.deleteMany({ where: account });
    await tx.plaidItem.deleteMany({ where: { id: itemId } });
  });
}

/** The sandbox logins that belong to a business's books: an account of theirs is on it, or a member of theirs owns it. */
export function sandboxItemsOf(businessId: string, client: PrismaClient = db) {
  return client.plaidItem.findMany({
    where: { environment: "sandbox", OR: [{ accounts: { some: { businessId } } }, { businessId }, { ownerUser: { memberships: { some: { businessId } } } }] },
    orderBy: { createdAt: "asc" },
  });
}
