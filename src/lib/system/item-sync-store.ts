// The database side of syncing ONE bank login. A login can serve several tenants (each account has its own), so this is the
// one place that writes transactions across tenants: every query is limited to the login's own accounts, and each row carries
// the tenant of its account (a trigger refuses anything else). Unassigned accounts store their rows too, with no tenant, so the
// login's cursor never skips them.
//
// The caller has already checked that the person or job may sync this login (syncPlaidItem).
import type { SyncStore, WriteOp } from "@/lib/plaid/sync";
import type { ExistingTxn } from "@/lib/plaid/map";
import { db } from "@/lib/db";
import type { PrismaClient } from "@/generated/prisma/client";

const toDate = (d: string) => new Date(`${d}T00:00:00Z`);
const toDay = (d: Date) => d.toISOString().slice(0, 10);
const chunks = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export function itemSyncStore(itemId: string, refresh: () => Promise<void>, client: PrismaClient = db): SyncStore & { timezoneOf(businessId: string): Promise<string> } {
  const ofItem = { plaidItemId: itemId };
  return {
    async accounts() {
      const rows = await client.bankAccount.findMany({ where: ofItem, select: { id: true, plaidAccountId: true, businessId: true } });
      // every account of a login has a Plaid id (database check)
      return new Map(rows.map((r) => [r.plaidAccountId!, { id: r.id, businessId: r.businessId }]));
    },
    refreshAccounts: refresh,
    async timezoneOf(businessId) {
      return (await client.business.findUniqueOrThrow({ where: { id: businessId }, select: { timezone: true } })).timezone;
    },
    async loadExisting(ids) {
      const out = new Map<string, ExistingTxn>();
      for (const part of chunks(ids, 1000)) {
        const rows = await client.bankTransaction.findMany({ where: { plaidTransactionId: { in: part }, account: ofItem }, include: { account: { select: { plaidAccountId: true } } } });
        for (const r of rows) {
          // asked for by Plaid id, on a login's own account: both ids are there
          out.set(r.plaidTransactionId!, {
            plaidTransactionId: r.plaidTransactionId!,
            accountPlaidId: r.account.plaidAccountId!,
            pendingTransactionId: r.pendingTransactionId,
            pending: r.pending,
            date: toDay(r.date),
            authorizedDate: r.authorizedDate ? toDay(r.authorizedDate) : null,
            amountCents: r.amountCents,
            rawDescription: r.rawDescription,
            merchantName: r.merchantName,
            paymentChannel: r.paymentChannel,
            pfcPrimary: r.pfcPrimary,
            pfcDetailed: r.pfcDetailed,
            pfcConfidence: r.pfcConfidence,
            pfcVersion: r.pfcVersion,
            removedAt: r.removedAt,
            supersededAt: r.supersededAt,
            isLate: r.isLate,
            adjustmentMonth: r.adjustmentMonth,
            adjustmentBaseCents: r.adjustmentBaseCents,
          });
        }
      }
      return out;
    },
    async lockedMonths(businessId, months) {
      if (!months.length) return new Set();
      const rows = await client.monthSnapshot.findMany({ where: { businessId, status: "LOCKED", month: { in: months } }, select: { month: true } });
      return new Set(rows.map((r) => r.month));
    },
    async apply(op: WriteOp) {
      switch (op.type) {
        case "create":
          await client.bankTransaction.createMany({
            data: op.rows.map(({ accountPlaidId: _a, date, authorizedDate, ...r }) => {
              void _a;
              return { ...r, date: toDate(date), authorizedDate: authorizedDate ? toDate(authorizedDate) : null };
            }),
            skipDuplicates: true,
          });
          return;
        case "update":
          await client.$transaction(
            op.rows.map((u) =>
              client.bankTransaction.update({
                where: { plaidTransactionId: u.plaidTransactionId, account: ofItem },
                data: { ...u.row, date: toDate(u.row.date), authorizedDate: u.row.authorizedDate ? toDate(u.row.authorizedDate) : null, removedAt: null, ...u.late },
              }),
            ),
            { timeout: 30_000 },
          );
          return;
        case "remove":
          await client.$transaction(
            op.rows.map((r) => client.bankTransaction.update({ where: { plaidTransactionId: r.plaidTransactionId, account: ofItem }, data: { removedAt: op.at, ...r.late } })),
            { timeout: 30_000 },
          );
          return;
        case "supersede":
          await client.bankTransaction.updateMany({ where: { plaidTransactionId: { in: op.ids }, supersededAt: null, account: ofItem }, data: { supersededAt: op.at } });
          return;
        case "audit":
          await client.auditLog.createMany({
            data: op.entries.map((e) => ({ businessId: e.businessId, actor: "plaid-sync", action: "late_change_needs_review", entity: "BankTransaction", entityId: e.entityId, payload: { message: e.message } })),
          });
          return;
      }
    },
    async commitCursor(cursor, at) {
      await client.plaidItem.update({ where: { id: itemId }, data: { cursor, lastSyncAt: at } });
    },
  };
}
