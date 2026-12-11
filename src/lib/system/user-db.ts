// What belongs to a PERSON rather than to a tenant: their user row, their memberships and the bank logins they own.
// Everything here is limited by the user's id. Reads only for now; managing banks comes with "My banks" (build step 16).
import type { PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";

export function userDb(userId: string, client: PrismaClient = db) {
  // an empty id would drop the filter altogether: Prisma ignores `undefined`
  if (typeof userId !== "string" || !userId) throw new Error("userDb needs a userId");
  const noToken = { accessTokenEnc: true } as const;

  return {
    user: () => client.user.findUnique({ where: { id: userId } }),
    memberships: () =>
      client.membership.findMany({ where: { userId }, select: { role: true, business: { select: { id: true, slug: true, name: true, type: true, timezone: true } } }, orderBy: { createdAt: "asc" } }),
    /** The banks this person signs in to. A bank with no recorded owner is nobody's. */
    plaidItems: (environment?: string) =>
      client.plaidItem.findMany({ where: { ownerUserId: userId, ...(environment ? { environment } : {}) }, omit: noToken, orderBy: { createdAt: "asc" } }),
    plaidItem: (id: string) => client.plaidItem.findFirst({ where: { id, ownerUserId: userId }, omit: noToken }),
  };
}
