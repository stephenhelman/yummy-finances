import type { PrismaClient } from "@/generated/prisma/client";
import { monthOfInstant } from "@/lib/dates";

type Client = Pick<PrismaClient, "bankTransaction" | "cloverPayment" | "monthSnapshot">;

/** The first month this tenant has anything in (a bank row, a sale or a locked report), or null. Bounds the year pickers. */
export async function earliestMonth(db: Client, business: { id: string; timezone: string }): Promise<string | null> {
  const businessId = business.id;
  const [txn, sale, snap] = await Promise.all([
    db.bankTransaction.findFirst({ where: { businessId, removedAt: null, supersededAt: null }, orderBy: { date: "asc" }, select: { date: true } }),
    db.cloverPayment.findFirst({ where: { businessId }, orderBy: { saleTime: "asc" }, select: { saleTime: true } }),
    db.monthSnapshot.findFirst({ where: { businessId }, orderBy: { month: "asc" }, select: { month: true } }),
  ]);
  const months = [txn?.date.toISOString().slice(0, 7), sale ? monthOfInstant(sale.saleTime, business.timezone) : undefined, snap?.month].filter((m): m is string => !!m);
  return months.sort()[0] ?? null;
}
