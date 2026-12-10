// Where "/" goes: the tenant last looked at, if it is still one of the person's, else their first membership. The remembered
// slug is a convenience for this one redirect: it never decides which tenant anything reads or writes.
import type { PrismaClient } from "@/generated/prisma/client";
import { userDb } from "@/lib/system/user-db";

export const LAST_TENANT_COOKIE = "yf_tenant";

export async function homeTenantSlug(client: PrismaClient, userId: string, remembered: string | undefined): Promise<string | null> {
  const mine = (await userDb(userId, client).memberships()).map((m) => m.business.slug);
  return mine.find((s) => s === remembered) ?? mine[0] ?? null;
}
