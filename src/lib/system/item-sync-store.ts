// The database side of syncing ONE bank login. A login can serve several tenants (each account has its own), so this is the
// one place that writes transactions across tenants: every query is limited to the login's own accounts, and each row carries
// the tenant of its account (a trigger refuses anything else). Unassigned accounts store their rows too, with no tenant, so the
// login's cursor never skips them.
//
// The caller has already checked that the person or job may sync this login (syncPlaidItem).
import type { SyncStore, WriteOp } from "@/lib/plaid/sync";
import type { ExistingTxn } from "@/lib/plaid/map";
import { MATCH_DAYS, matchRows } from "@/lib/statements/match";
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
    async reconcileStatements(upserted, removed, at) {
      const changed = new Map<string, string[]>();
      const mark = (businessId: string | null, date: Date) => {
        if (businessId) (changed.get(businessId) ?? changed.set(businessId, []).get(businessId)!).push(toDay(date));
      };

      // a Plaid row that went away: the statement row it had replaced counts again
      for (const part of chunks(removed, 1000)) {
        const gone = await client.bankTransaction.findMany({ where: { plaidTransactionId: { in: part }, account: ofItem }, select: { id: true } });
        const back = await client.bankTransaction.findMany({ where: { source: "STATEMENT", supersededById: { in: gone.map((g) => g.id) }, account: ofItem }, select: { id: true, businessId: true, date: true } });
        for (const b of back) mark(b.businessId, b.date);
        await client.bankTransaction.updateMany({ where: { id: { in: back.map((b) => b.id) }, account: ofItem }, data: { supersededAt: null, supersededById: null } });
      }

      // most logins have no statement rows at all
      if (!upserted.length || !(await client.bankTransaction.findFirst({ where: { source: "STATEMENT", account: ofItem }, select: { id: true } }))) return changed;
      const arrived = [];
      for (const part of chunks(upserted, 1000)) {
        arrived.push(...(await client.bankTransaction.findMany({ where: { plaidTransactionId: { in: part }, account: ofItem, source: "PLAID", pending: false, removedAt: null, supersededAt: null } })));
      }
      const audits = new Map<string, { statementKept: number; statementReplaced: number }>();
      for (const accountId of new Set(arrived.map((a) => a.accountId))) {
        const mine = arrived.filter((a) => a.accountId === accountId);
        const dates = mine.map((a) => (a.authorizedDate ?? a.date).getTime()).sort((a, b) => a - b);
        // wider than a match: a statement's posting date can be a few days after the purchase date it is matched on
        const window = { gte: new Date(dates[0] - 2 * MATCH_DAYS * 86_400_000), lte: new Date(dates[dates.length - 1] + 2 * MATCH_DAYS * 86_400_000) };
        const statement = await client.bankTransaction.findMany({ where: { accountId, source: "STATEMENT", supersededAt: null, removedAt: null, date: window } });
        if (!statement.length) continue;
        // already settled on an earlier run: neither side is matched a second time
        const takenPlaid = new Set((await client.bankTransaction.findMany({ where: { accountId, source: "STATEMENT", supersededById: { in: mine.map((m) => m.id) } }, select: { supersededById: true } })).map((r) => r.supersededById));
        const takenStatement = new Set((await client.bankTransaction.findMany({ where: { accountId, source: "PLAID", supersededById: { in: statement.map((s) => s.id) } }, select: { supersededById: true } })).map((r) => r.supersededById));
        const statementById = new Map(statement.filter((s) => !takenStatement.has(s.id)).map((s) => [s.id, s]));
        const plaidById = new Map(mine.filter((m) => !takenPlaid.has(m.id)).map((m) => [m.id, m]));
        const matches = matchRows(
          [...statementById.values()].map((s) => ({ id: s.id, date: toDay(s.date), txnDate: s.authorizedDate ? toDay(s.authorizedDate) : null, amountCents: s.amountCents })),
          [...plaidById.values()].map((p) => ({ id: p.id, date: toDay(p.date), authorizedDate: p.authorizedDate ? toDay(p.authorizedDate) : null, amountCents: p.amountCents })),
          // a Plaid row that was here when the statement was imported was weighed then
          { allow: (s, p) => plaidById.get(p)!.createdAt > statementById.get(s)!.createdAt },
        );
        for (const [statementId, plaidId] of matches) {
          const s = statementById.get(statementId)!;
          const p = plaidById.get(plaidId)!;
          const months = [toDay(s.date).slice(0, 7), toDay(p.date).slice(0, 7)];
          const locked = !!s.businessId && !!(await client.monthSnapshot.findFirst({ where: { businessId: s.businessId, status: "LOCKED", month: { in: months } }, select: { id: true } }));
          if (locked) {
            // a locked report counted the statement row: it stays, and the Plaid row does not count
            await client.bankTransaction.update({ where: { id: p.id, account: ofItem }, data: { supersededAt: at, supersededById: s.id, isLate: false, adjustmentMonth: null, adjustmentBaseCents: null, pairId: null } });
          } else {
            await client.$transaction([
              client.bankTransaction.update({ where: { id: s.id, account: ofItem }, data: { supersededAt: at, supersededById: p.id, pairId: null } }),
              // what a person decided carries over
              ...(s.categorySource === "MANUAL" && p.categorySource !== "MANUAL"
                ? [client.bankTransaction.update({ where: { id: p.id, account: ofItem }, data: { kind: s.kind, categoryId: s.categoryId, categorySource: "MANUAL", ruleId: null, pairId: null, reviewStatus: s.reviewStatus, confirmed: s.confirmed, normalizedMerchant: s.normalizedMerchant } })]
                : []),
            ]);
            mark(s.businessId, s.date);
          }
          if (s.businessId) {
            const a = audits.get(s.businessId) ?? audits.set(s.businessId, { statementKept: 0, statementReplaced: 0 }).get(s.businessId)!;
            a[locked ? "statementKept" : "statementReplaced"]++;
          }
        }
      }
      for (const [businessId, payload] of audits) {
        await client.auditLog.create({ data: { businessId, actor: "plaid-sync", action: "statement.superseded", entity: "BankTransaction", payload } });
      }
      return changed;
    },
    async commitCursor(cursor, at) {
      await client.plaidItem.update({ where: { id: itemId }, data: { cursor, lastSyncAt: at } });
    },
  };
}
