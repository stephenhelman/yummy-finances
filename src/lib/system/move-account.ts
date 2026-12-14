// Moving one bank account (and every transaction of it) from one tenant's books to another's, or to nobody's. The account's own
// tenant is the only thing that decides which books its rows are in (the database keeps rows and account together), so this
// is the one place that changes it.
//
// The rules, in the order they are checked:
//  - only the owner of the bank login (or of a statement-only account) moves it, and only between tenants they are OWNER or
//    ADMIN of;
//  - nothing moves if any of the account's rows are in a month that is LOCKED in the tenant it leaves or the one it joins
//    (that month's report already counted them, or is about to be missing them): the answer says which months;
//  - what a person categorized by hand is lost in the move: the person is told how many, and has to confirm that number;
//  - the rows arrive blank (no category, rule, pair or late flag) and the target's own rules categorize them; whatever was
//    paired with them in the source is paired again among what is left there.
// One sync at a time per login (the same lock as syncing), so rows never arrive in the middle of a move.
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { accountLockKey, ownedBy } from "@/lib/bank-account";
import { applyRules, isFrozen } from "@/lib/rules/apply";
import { prismaRulesStore } from "@/lib/rules/prisma-store";
import { claimAppLock, releaseAppLock } from "@/lib/system/app-lock";
import { systemScope } from "@/lib/system/scope";

type Tenant = { id: string; name: string };
export type MovePlan =
  | { ok: false; reason: string }
  | { ok: true; itemId: string | null; accountName: string; from: Tenant | null; to: Tenant | null; rows: number; manual: number; settlements: number };
export type MoveResult =
  | { ok: false; reason: string }
  | { ok: true; rows: number; manual: number; /** the tenants whose rules could not be applied afterwards (the next sync tries again) */ rulesFailed: string[] };

const chunks = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const day = (d: Date) => d.toISOString().slice(0, 10);

type Db = Pick<PrismaClient, "bankAccount" | "bankTransaction" | "membership" | "monthSnapshot" | "business" | "settlement" | "auditLog">;

/** Every month of the account's rows that matters to a tenant's books: the day it happened, and the month it was adjusted into. */
async function monthsOf(c: Db, accountId: string): Promise<string[]> {
  const rows = await c.bankTransaction.findMany({ where: { accountId }, select: { date: true, adjustmentMonth: true } });
  const out = new Set<string>();
  for (const r of rows) {
    out.add(day(r.date).slice(0, 7));
    if (r.adjustmentMonth) out.add(r.adjustmentMonth);
  }
  return [...out].sort();
}

async function lockedAmong(c: Db, businessId: string, months: string[]): Promise<string[]> {
  if (!months.length) return [];
  return (await c.monthSnapshot.findMany({ where: { businessId, status: "LOCKED", month: { in: months } }, select: { month: true }, orderBy: { month: "asc" } })).map((s) => s.month);
}

/** Looks at the move and says what it would do, or why it can't. Changes nothing. */
export async function planMove(userId: string, accountId: string, toBusinessId: string | null, client: Db = db): Promise<MovePlan> {
  const account = await client.bankAccount.findFirst({ where: { id: accountId, ...ownedBy(userId) }, include: { business: { select: { id: true, name: true } } } });
  if (!account) return { ok: false, reason: "That account was not found." };
  const from: Tenant | null = account.business;
  if ((from?.id ?? null) === toBusinessId) return { ok: false, reason: "That account is already there." };

  const mayManage = async (businessId: string) => !!(await client.membership.findFirst({ where: { userId, businessId, role: { in: ["OWNER", "ADMIN"] } }, select: { id: true } }));
  let to: Tenant | null = null;
  if (toBusinessId) {
    to = await client.business.findUnique({ where: { id: toBusinessId }, select: { id: true, name: true } });
    if (!to || !(await mayManage(to.id))) return { ok: false, reason: "You can only move accounts to a business you own or administer." };
  }
  if (from && !(await mayManage(from.id))) return { ok: false, reason: `You are not an owner or admin of ${from.name}, so its accounts can't be changed from here.` };

  const months = await monthsOf(client, accountId);
  for (const t of [from, to]) {
    const locked = t ? await lockedAmong(client, t.id, months) : [];
    if (locked.length) return { ok: false, reason: `This account has transactions in ${locked.join(", ")}, which ${locked.length === 1 ? "is" : "are"} locked for ${t!.name}. Nothing moves while a locked report would change.` };
  }
  const [rows, manual, settlements] = await Promise.all([
    client.bankTransaction.count({ where: { accountId } }),
    client.bankTransaction.count({ where: { accountId, categorySource: "MANUAL" } }),
    client.settlement.count({ where: { bankTransaction: { accountId } } }),
  ]);
  return { ok: true, itemId: account.plaidItemId, accountName: account.name, from, to, rows, manual, settlements };
}

/**
 * Does the move. `expectManual` is the number the person was shown and confirmed: if it has changed since (someone categorized
 * more), nothing happens and they are asked again.
 */
export async function moveAccount(args: { userId: string; actor: string; accountId: string; toBusinessId: string | null; expectManual: number }, client: PrismaClient = db): Promise<MoveResult> {
  const { userId, actor, accountId, toBusinessId, expectManual } = args;
  const plan = await planMove(userId, accountId, toBusinessId, client);
  if (!plan.ok) return plan;
  if (plan.manual !== expectManual) return { ok: false, reason: `The number of hand-categorized transactions changed from ${expectManual} to ${plan.manual}. Look again and confirm.` };

  const key = accountLockKey({ id: accountId, plaidItemId: plan.itemId });
  if (!(await claimAppLock(key, "10 minutes"))) return { ok: false, reason: "This bank is being synced. Try again in a minute." };
  let movedDates: string[] = [];
  try {
    movedDates = await client.$transaction(
      async (tx) => {
        // looked at again inside the transaction, with the sync held off
        const again = await planMove(userId, accountId, toBusinessId, tx);
        if (!again.ok) throw new Refused(again.reason);
        if (again.manual !== expectManual) throw new Refused("The transactions changed while you were deciding. Look again and confirm.");

        const txns = await tx.bankTransaction.findMany({ where: { accountId }, select: { id: true, date: true, pairId: true } });
        const ids = txns.map((t) => t.id);
        const pairIds = new Set(txns.map((t) => t.pairId).filter((p): p is string => !!p));

        // what was paired with these rows in the source: pair again among what is left (never a row whose month is locked)
        if (plan.from && pairIds.size) {
          const locked = new Set((await tx.monthSnapshot.findMany({ where: { businessId: plan.from.id, status: "LOCKED" }, select: { month: true } })).map((s) => s.month));
          const others = await tx.bankTransaction.findMany({ where: { businessId: plan.from.id, accountId: { not: accountId }, pairId: { in: [...pairIds] } }, select: { id: true, date: true, isLate: true, adjustmentMonth: true } });
          const free = others.filter((o) => !isFrozen({ date: day(o.date), isLate: o.isLate, adjustmentMonth: o.adjustmentMonth }, locked)).map((o) => o.id);
          for (const part of chunks(free, 500)) await tx.bankTransaction.updateMany({ where: { id: { in: part } }, data: BLANK });
        }
        // the rows leave blank
        for (const part of chunks(ids, 500)) await tx.settlement.deleteMany({ where: { bankTransactionId: { in: part } } });
        await tx.bankTransaction.updateMany({ where: { accountId }, data: BLANK });
        // the account, then its rows. Rows follow the account by themselves when it leaves a tenant (ON UPDATE CASCADE); they have
        // to be told when it joins one from nobody's
        await tx.bankAccount.update({ where: { id: accountId }, data: { businessId: toBusinessId } });
        // statements the same way: documents first, their lines and then the rows that point at them
        await tx.statementDocument.updateMany({ where: { accountId }, data: { businessId: toBusinessId } });
        await tx.statementLine.updateMany({ where: { document: { accountId } }, data: { businessId: toBusinessId } });
        await tx.bankTransaction.updateMany({ where: { accountId }, data: { businessId: toBusinessId } });

        const payload = { accountId, account: plan.accountName, from: plan.from?.id ?? null, to: plan.to?.id ?? null, rows: plan.rows, manualCategorizationsLost: plan.manual };
        for (const t of [plan.from, plan.to]) {
          if (t) await tx.auditLog.create({ data: { businessId: t.id, actor, action: "bankAccount.move", entity: "BankAccount", entityId: accountId, payload } });
        }
        return [...new Set(txns.map((t) => day(t.date)))];
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message };
    throw e;
  } finally {
    await releaseAppLock(key);
  }

  // The rules, now the rows are in place: the target categorizes what arrived, the source pairs what is left
  const rulesFailed: string[] = [];
  for (const t of [plan.from, plan.to]) {
    if (!t || !movedDates.length) continue;
    try {
      await applyRules(prismaRulesStore(systemScope(t.id, client).db, t.id), { dates: movedDates });
    } catch {
      rulesFailed.push(t.name);
    }
  }
  return { ok: true, rows: plan.rows, manual: plan.manual, rulesFailed };
}

class Refused extends Error {}

/** What a transaction is before anything has classified it. */
const BLANK = {
  kind: null,
  categoryId: null,
  categorySource: "NONE",
  ruleId: null,
  pairId: null,
  reviewStatus: "NEEDS_REVIEW",
  confirmed: false,
  isLate: false,
  adjustmentMonth: null,
  adjustmentBaseCents: null,
} satisfies Prisma.BankTransactionUncheckedUpdateManyInput;
