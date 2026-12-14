import type { PrismaClient } from "@/generated/prisma/client";
import { monthBounds } from "@/lib/dates";
import { computeRevenue, type RevenueResult } from "@/lib/revenue";

/** Loads a month's Clover rows (by saleTime) and computes revenue. Read-only. */
export async function loadMonthRevenue(db: Pick<PrismaClient, "cloverPayment" | "cloverRefund">, args: {
  businessId: string;
  timezone: string;
  month: string;
  /** The tenant's sales tax warning, in basis points. null = no warning; unset = the default. */
  warnRateBps?: number | null;
}): Promise<RevenueResult> {
  const { businessId, timezone, month } = args;
  const { start, end } = monthBounds(month, timezone);
  const where = { businessId, saleTime: { gte: start, lt: end } };
  const [payments, refunds] = await Promise.all([
    db.cloverPayment.findMany({
      where,
      select: { amountCents: true, taxCents: true, tipCents: true, isCash: true, tenderLabel: true, result: true, excluded: true, saleTime: true },
    }),
    db.cloverRefund.findMany({
      where,
      select: { amountCents: true, taxCents: true, isCash: true, tenderLabel: true, status: true, voided: true, saleTime: true },
    }),
  ]);
  return computeRevenue({ month, timezone, payments, refunds, warnRateBps: args.warnRateBps });
}
