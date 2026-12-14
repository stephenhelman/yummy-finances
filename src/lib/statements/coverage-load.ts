// Coverage of one tenant's accounts, month by month, from the database. Read only.
import { institutionOf } from "@/lib/bank-account";
import { currentMonth, addMonths } from "@/lib/dates";
import { earliestMonth } from "@/lib/report/history";
import { gaps, type AccountData, type Cover } from "@/lib/statements/coverage";
import { dayIn } from "@/lib/statements/service";
import type { TenantDb } from "@/lib/system/tenant-db";

type Client = Pick<TenantDb, "bankAccount" | "bankTransaction" | "cloverPayment" | "monthSnapshot" | "statementDocument">;
export type MonthGaps = { month: string; accounts: { name: string; cover: Exclude<Cover, "full"> }[] };

const day = (d: Date) => d.toISOString().slice(0, 10);

async function accountData(db: Client, business: { id: string; timezone: string }): Promise<(AccountData & { name: string })[]> {
  const businessId = business.id;
  const accounts = await db.bankAccount.findMany({ where: { businessId, included: true }, include: { plaidItem: { select: { institutionName: true, lastSyncAt: true } } }, orderBy: { createdAt: "asc" } });
  const out: (AccountData & { name: string })[] = [];
  for (const a of accounts) {
    const first = await db.bankTransaction.findFirst({ where: { businessId, accountId: a.id, source: "PLAID", pending: false, removedAt: null, supersededAt: null }, orderBy: { date: "asc" }, select: { date: true } });
    const docs = await db.statementDocument.findMany({ where: { businessId, accountId: a.id, status: "IMPORTED" }, select: { periodStart: true, periodEnd: true } });
    // a connected account that has synced and never had a transaction says nothing about how far back it reaches
    if (a.plaidItemId && a.plaidItem?.lastSyncAt && !first && !docs.length) continue;
    out.push({
      name: `${institutionOf(a)}${a.mask ? ` ••${a.mask}` : ` ${a.name}`}`,
      plaidFrom: first ? day(first.date) : null,
      plaidTo: first && a.plaidItem?.lastSyncAt ? dayIn(a.plaidItem.lastSyncAt, business.timezone) : null,
      statements: docs.map((d) => ({ from: day(d.periodStart), to: day(d.periodEnd) })),
    });
  }
  return out;
}

/** The months with a gap among `months`, or among every month from the tenant's first data to now. */
export async function loadGaps(db: Client, business: { id: string; timezone: string }, months?: readonly string[], now = new Date()): Promise<MonthGaps[]> {
  let list = months;
  if (!list) {
    const cur = currentMonth(now, business.timezone);
    const all: string[] = [];
    for (let m = (await earliestMonth(db, business)) ?? cur; m <= cur; m = addMonths(m, 1)) all.push(m);
    list = all;
  }
  return gaps(await accountData(db, business), list, dayIn(now, business.timezone)).map((g) => ({ month: g.month, accounts: g.accounts.map((a) => ({ name: a.account.name, cover: a.cover })) }));
}
