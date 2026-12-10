// Linking Clover refunds to their payments is one set-based UPDATE ... FROM, which a tenant client refuses (raw SQL), so it
// takes the businessId and filters BOTH sides by it.
import type { PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";

/** Idempotent. A refund can reference a payment from a month that hasn't been synced; it links once that payment is stored. */
export async function linkCloverRefunds(businessId: string, client: Pick<PrismaClient, "$executeRaw"> = db): Promise<number> {
  if (!businessId) throw new Error("linkCloverRefunds needs a businessId");
  return client.$executeRaw`
    UPDATE "CloverRefund" r SET "paymentId" = p."id"
    FROM "CloverPayment" p
    WHERE r."businessId" = ${businessId} AND r."paymentId" IS NULL
      AND r."cloverPaymentId" = p."cloverId" AND p."businessId" = r."businessId"`;
}
