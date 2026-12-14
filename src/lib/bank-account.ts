// What a bank account is, whether it came from Plaid or only from statements (see BankAccount in prisma/schema.prisma).

/** The bank's name: the login's for a Plaid account, the account's own for a statement-only one. */
export const institutionOf = (a: { institutionName: string | null; plaidItem: { institutionName: string | null } | null }): string =>
  a.plaidItem?.institutionName ?? a.institutionName ?? "Bank";

/** The accounts a person may move: on a bank login they own, or statement-only ones they own. */
export function ownedBy(userId: string) {
  // an empty id would drop the filter altogether: Prisma ignores `undefined`
  if (typeof userId !== "string" || !userId) throw new Error("ownedBy needs a userId");
  return { OR: [{ plaidItem: { ownerUserId: userId } }, { plaidItemId: null, ownerUserId: userId }] };
}

/** The AppLock key held while an account's rows change: its login's (the sync lock), or its own if it has no login. */
export const accountLockKey = (a: { id: string; plaidItemId: string | null }): string => (a.plaidItemId ? `plaid-item:${a.plaidItemId}` : `bank-account:${a.id}`);
