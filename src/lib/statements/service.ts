// Uploaded statements in one tenant: save and preview, import, delete, and the original file. Everything goes through the
// tenant's scope, and everything here needs OWNER or ADMIN. A statement's contents are never logged: audit entries carry ids
// and counts.
import { createHash } from "node:crypto";
import { institutionOf, accountLockKey } from "@/lib/bank-account";
import { applyRules, isFrozen } from "@/lib/rules/apply";
import { prismaRulesStore } from "@/lib/rules/prisma-store";
import { newBlobKey, type FileStore } from "@/lib/statements/blob";
import { TooManyPages } from "@/lib/statements/extract";
import { planImport, standingBlocks, type Block, type Confirmations } from "@/lib/statements/plan";
import { readStatementFile } from "@/lib/statements/read";
import { tieOut, type TieOut } from "@/lib/statements/tieout";
import { UnknownFormat, type ParsedStatement } from "@/lib/statements/types";
import { claimAppLock, releaseAppLock } from "@/lib/system/app-lock";
import type { TenantScope } from "@/lib/system/scope";
import { TenantViolation, type TenantDb } from "@/lib/system/tenant-db";

export const MAX_BYTES = 4 * 1024 * 1024;
export const MAX_PAGES = 60;
const PARSER_VERSION = 1;

/** A refusal whose message is safe to show. */
export class StatementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatementError";
  }
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const date = (d: string) => new Date(`${d}T00:00:00Z`);
export const dayIn = (instant: Date, timezone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(instant);
const chunks = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

function mayManage(scope: TenantScope) {
  if (scope.role !== "OWNER" && scope.role !== "ADMIN") throw new TenantViolation("Statements: only an owner or admin");
}

const withBank = { plaidItem: { select: { institutionName: true, lastSyncAt: true } } } as const;

/** The accounts a statement can be uploaded to: this tenant's. */
export async function uploadAccounts(scope: TenantScope) {
  mayManage(scope);
  const accounts = await scope.db.bankAccount.findMany({ where: { businessId: scope.businessId }, include: withBank, orderBy: [{ createdAt: "asc" }] });
  return accounts.map((a) => ({ id: a.id, label: `${institutionOf(a)} · ${a.name}${a.mask ? ` ••••${a.mask}` : ""}`, type: a.type }));
}

function linesOf(s: ParsedStatement) {
  return s.rows.map((r, i) => ({ lineNo: i + 1, page: r.page, section: r.section, date: date(r.date), txnDate: "txnDate" in r && r.txnDate ? date(r.txnDate) : null, description: r.description, amountCents: r.amountCents, checkNumber: "checkNumber" in r ? (r.checkNumber ?? null) : null }));
}

export type UploadedPart = { id: string; existing: boolean; last4: string };
/** An account in the file that this business has no account for: it can be added, or left out. */
export type UnmatchedPart = { last4: string; bank: string; kind: "checking" | "savings" | "credit card" };
export type Uploaded = { documents: UploadedPart[]; unmatched: UnmatchedPart[]; alreadyImported: string[] };

function describe(s: ParsedStatement): UnmatchedPart {
  if (s.format === "boa-checking") return { last4: s.last4, bank: "Bank of America", kind: "checking" };
  if (s.format === "chase-card") return { last4: s.last4, bank: "Chase", kind: "credit card" };
  return { last4: s.last4, bank: "Chase", kind: /savings/i.test(s.accountName) ? "savings" : "checking" };
}

/**
 * Reads the file and saves one preview per account in it. A file with one account goes to the chosen account (the preview
 * says so if the numbers differ). Otherwise each account in the file goes to this business's account at that bank with those
 * last four digits; the ones it has none for are returned, and nothing is saved for them.
 */
export async function uploadStatement(scope: TenantScope, args: { accountId: string; bytes: Uint8Array; userId: string | null; actor: string }, store: FileStore): Promise<Uploaded> {
  mayManage(scope);
  const { businessId } = scope;
  const { bytes } = args;
  const accounts = await scope.db.bankAccount.findMany({ where: { businessId }, include: withBank });
  const chosen = args.accountId ? accounts.find((a) => a.id === args.accountId) : undefined;
  if (args.accountId && !chosen) throw new StatementError("Choose one of this business's accounts.");
  if (bytes.length > MAX_BYTES) throw new StatementError("That file is over 4 MB.");
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new StatementError("That file is not a PDF.");

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let read: Awaited<ReturnType<typeof readStatementFile>>;
  try {
    read = await readStatementFile(bytes, MAX_PAGES);
  } catch (e) {
    if (e instanceof UnknownFormat) throw new StatementError(e.message);
    if (e instanceof TooManyPages) throw new StatementError(`That file has ${e.pages} pages. The limit is ${MAX_PAGES}.`);
    // the library's own messages can quote the file: keep only the kind of error
    throw new StatementError(`That PDF could not be read (${e instanceof Error ? e.name : "unknown error"}).`);
  }
  const { statements, pageCount } = read;

  const out: Uploaded = { documents: [], unmatched: [], alreadyImported: [] };
  const targets: { statement: ParsedStatement; accountId: string }[] = [];
  for (const s of statements) {
    const part = describe(s);
    const fits = accounts.filter((a) => a.mask === s.last4 && a.type === (part.kind === "credit card" ? "credit" : "depository") && institutionOf(a).toLowerCase().includes(part.bank.toLowerCase()));
    const account = statements.length === 1 && chosen ? chosen : (fits.find((a) => a.id === chosen?.id) ?? (fits.length === 1 ? fits[0] : undefined));
    // two accounts in a file never go to the same account here
    if (!account || targets.some((t) => t.accountId === account.id)) out.unmatched.push(part);
    else targets.push({ statement: s, accountId: account.id });
  }

  for (const { statement: s, accountId } of targets) {
    const same = await scope.db.statementDocument.findFirst({ where: { businessId, accountId, sha256 }, select: { id: true, status: true, blobKey: true } });
    if (same?.status === "IMPORTED") {
      out.alreadyImported.push(s.last4);
      continue;
    }
    if (same?.blobKey) {
      out.documents.push({ id: same.id, existing: true, last4: s.last4 });
      continue;
    }
    // each preview keeps its own copy of the file, so deleting one never takes another's away
    const blobKey = newBlobKey();
    await store.put(blobKey, bytes);
    try {
      if (same) {
        // a preview whose original had been deleted: the same file again
        await scope.db.statementDocument.update({ where: { id: same.id }, data: { blobKey, originalDeletedAt: null } });
        out.documents.push({ id: same.id, existing: true, last4: s.last4 });
        continue;
      }
      const result = tieOut(s);
      const id = await scope.db.$transaction(async (tx) => {
        const doc = await tx.statementDocument.create({
          data: {
            businessId, accountId, uploadedByUserId: args.userId, format: s.format, parserVersion: PARSER_VERSION, last4: s.last4,
            periodStart: date(s.periodStart), periodEnd: date(s.periodEnd), openingCents: s.openingCents, closingCents: s.closingCents,
            tieOut: result, sha256, blobKey, byteSize: bytes.length, pageCount,
          },
        });
        for (const part of chunks(linesOf(s), 500)) await tx.statementLine.createMany({ data: part.map((l) => ({ ...l, businessId, documentId: doc.id })) });
        await tx.auditLog.create({ data: { businessId, actor: args.actor, action: "statement.upload", entity: "StatementDocument", entityId: doc.id, payload: { accountId, lines: s.rows.length, tieOut: result.ok } } });
        return doc.id;
      });
      out.documents.push({ id, existing: false, last4: s.last4 });
    } catch (e) {
      await store.delete(blobKey).catch(() => undefined);
      throw e;
    }
  }
  if (!out.documents.length && !out.unmatched.length) throw new StatementError("This file has already been imported for this account.");
  return out;
}

type Reader = Pick<TenantDb, "bankAccount" | "bankTransaction" | "monthSnapshot" | "statementDocument" | "statementLine">;

/** The saved statement and, from the data as it is now, what importing it would do. null = not this tenant's. */
async function planFor(db: Reader, businessId: string, timezone: string, documentId: string) {
  const doc = await db.statementDocument.findFirst({ where: { id: documentId, businessId } });
  if (!doc) return null;
  const account = await db.bankAccount.findFirstOrThrow({ where: { id: doc.accountId, businessId }, include: withBank });
  const [others, lines, rows, locked, imported] = await Promise.all([
    db.bankAccount.findMany({ where: { businessId, id: { not: account.id } }, select: { mask: true } }),
    db.statementLine.findMany({ where: { businessId, documentId }, orderBy: { lineNo: "asc" } }),
    db.bankTransaction.findMany({ where: { businessId, accountId: account.id, source: "PLAID", pending: false, removedAt: null, supersededAt: null }, select: { id: true, date: true, authorizedDate: true, amountCents: true, rawDescription: true } }),
    db.monthSnapshot.findMany({ where: { businessId, status: "LOCKED" }, select: { month: true } }),
    db.statementDocument.findMany({ where: { businessId, accountId: account.id, status: "IMPORTED", id: { not: doc.id } }, select: { periodStart: true, periodEnd: true } }),
  ]);
  const plan = planImport({
    format: doc.format,
    last4: doc.last4,
    periodStart: day(doc.periodStart),
    periodEnd: day(doc.periodEnd),
    tieOutOk: (doc.tieOut as unknown as TieOut).ok === true,
    account: { institution: institutionOf(account), type: account.type, mask: account.mask, connected: !!account.plaidItemId, lastSyncDay: account.plaidItem?.lastSyncAt ? dayIn(account.plaidItem.lastSyncAt, timezone) : null },
    otherMasks: others.map((o) => o.mask).filter((m): m is string => !!m),
    lines: lines.map((l) => ({ id: l.id, lineNo: l.lineNo, date: day(l.date), txnDate: l.txnDate ? day(l.txnDate) : null, amountCents: l.amountCents, description: l.description })),
    plaidRows: rows.map((r) => ({ id: r.id, date: day(r.date), authorizedDate: r.authorizedDate ? day(r.authorizedDate) : null, amountCents: r.amountCents, description: r.rawDescription })),
    lockedMonths: new Set(locked.map((l) => l.month)),
    imported: imported.map((d) => ({ from: day(d.periodStart), to: day(d.periodEnd) })),
  });
  return { doc, account, lines, plan };
}

export type Preview = NonNullable<Awaited<ReturnType<typeof loadPreview>>>;

export async function loadPreview(scope: TenantScope, timezone: string, documentId: string) {
  mayManage(scope);
  const found = await planFor(scope.db, scope.businessId, timezone, documentId);
  if (!found) return null;
  const { doc, account, lines, plan } = found;
  return {
    doc,
    tieOut: doc.tieOut as unknown as TieOut,
    account: { label: `${institutionOf(account)} · ${account.name}${account.mask ? ` ••••${account.mask}` : ""}`, included: account.included },
    lines,
    plan: doc.status === "PREVIEW" ? plan : null,
  };
}

export async function listStatements(scope: TenantScope) {
  mayManage(scope);
  const docs = await scope.db.statementDocument.findMany({
    where: { businessId: scope.businessId },
    include: { account: { include: withBank }, _count: { select: { lines: true } } },
    orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }],
  });
  return docs.map((d) => ({
    id: d.id, status: d.status, periodStart: day(d.periodStart), periodEnd: day(d.periodEnd), lines: d._count.lines, hasOriginal: !!d.blobKey,
    account: `${institutionOf(d.account)} · ${d.account.name}${d.account.mask ? ` ••••${d.account.mask}` : ""}`,
  }));
}

/** Runs `fn` with the account's rows held still: the same lock as syncing and moving. */
async function withAccountLock<T>(scope: TenantScope, documentId: string, fn: () => Promise<T>): Promise<T> {
  const doc = await scope.db.statementDocument.findFirst({ where: { id: documentId, businessId: scope.businessId }, select: { account: { select: { id: true, plaidItemId: true } } } });
  if (!doc) throw new StatementError("That statement was not found.");
  const key = accountLockKey(doc.account);
  if (!(await claimAppLock(key, "10 minutes"))) throw new StatementError("This account is being synced. Try again in a minute.");
  try {
    return await fn();
  } finally {
    await releaseAppLock(key);
  }
}

/** Sorts what changed into categories and pairs. A failure does not undo the change: the next sync tries again. */
async function rulesAround(scope: TenantScope, dates: string[]): Promise<boolean> {
  if (!dates.length) return true;
  try {
    await applyRules(prismaRulesStore(scope.db, scope.businessId), { dates });
    return true;
  } catch {
    return false;
  }
}

export type ImportResult = { ok: false; reason: string; blocks?: Block[] } | { ok: true; imported: number; skipped: number; rulesFailed: boolean };

export async function importStatement(scope: TenantScope, timezone: string, args: { documentId: string; actor: string; confirmed: Confirmations }, now = new Date()): Promise<ImportResult> {
  mayManage(scope);
  const { businessId } = scope;
  const done = await withAccountLock(scope, args.documentId, () =>
    scope.db.$transaction(
      async (tx) => {
        const found = await planFor(tx, businessId, timezone, args.documentId);
        if (!found) return { ok: false as const, reason: "That statement was not found." };
        const { doc, lines, plan } = found;
        if (doc.status !== "PREVIEW") return { ok: false as const, reason: "That statement has already been imported." };
        const blocks = standingBlocks(plan, args.confirmed);
        if (blocks.length) return { ok: false as const, reason: blocks[0].message, blocks };

        const fresh = lines.filter((l) => plan.fates.get(l.id) === "new");
        const skipped = lines.filter((l) => plan.fates.get(l.id) !== "new");
        for (const part of chunks(fresh, 500)) {
          await tx.bankTransaction.createMany({
            data: part.map((l) => ({ businessId, accountId: doc.accountId, source: "STATEMENT" as const, statementLineId: l.id, date: l.date, authorizedDate: l.txnDate, amountCents: l.amountCents, rawDescription: l.description })),
          });
        }
        for (const [disposition, set] of [["IMPORTED", fresh], ["SKIPPED_OVERLAP", skipped]] as const) {
          for (const part of chunks(set, 500)) await tx.statementLine.updateMany({ where: { businessId, id: { in: part.map((l) => l.id) } }, data: { disposition } });
        }
        await tx.statementDocument.update({ where: { id: doc.id }, data: { status: "IMPORTED", importedAt: now } });
        await tx.auditLog.create({
          data: { businessId, actor: args.actor, action: "statement.import", entity: "StatementDocument", entityId: doc.id, payload: { accountId: doc.accountId, imported: fresh.length, skipped: skipped.length, confirmedLast4: !!args.confirmed.last4, acceptedDifferences: plan.blocks.some((b) => b.code === "differences") } },
        });
        return { ok: true as const, imported: fresh.length, skipped: skipped.length, dates: [...new Set(fresh.map((l) => day(l.date)))] };
      },
      { timeout: 60_000, maxWait: 10_000 },
    ),
  );
  if (!done.ok) return done;
  return { ok: true, imported: done.imported, skipped: done.skipped, rulesFailed: !(await rulesAround(scope, done.dates)) };
}

export type DeletePlan = { ok: false; reason: string } | { ok: true; rows: number; manual: number };

/** What deleting a statement would remove, or why it can't be. */
export async function planDelete(db: Reader, businessId: string, documentId: string): Promise<DeletePlan> {
  const doc = await db.statementDocument.findFirst({ where: { id: documentId, businessId }, select: { id: true } });
  if (!doc) return { ok: false, reason: "That statement was not found." };
  const rows = await db.bankTransaction.findMany({ where: { businessId, statementLine: { documentId } }, select: { date: true, adjustmentMonth: true, categorySource: true } });
  // rows that one of these replaced count again once it is gone, so their months change too
  const revived = await db.bankTransaction.findMany({ where: { businessId, supersededBy: { statementLine: { documentId } } }, select: { date: true } });
  const months = [...new Set([...rows.flatMap((r) => [day(r.date).slice(0, 7), ...(r.adjustmentMonth ? [r.adjustmentMonth] : [])]), ...revived.map((r) => day(r.date).slice(0, 7))])];
  const locked = months.length ? await db.monthSnapshot.findMany({ where: { businessId, status: "LOCKED", month: { in: months } }, select: { month: true }, orderBy: { month: "asc" } }) : [];
  if (locked.length) return { ok: false, reason: `Its transactions are in ${locked.map((l) => l.month).join(", ")}, which ${locked.length === 1 ? "is" : "are"} locked. A locked report does not change.` };
  return { ok: true, rows: rows.length, manual: rows.filter((r) => r.categorySource === "MANUAL").length };
}

/** Removes the statement, the transactions imported from it and the original. `expectManual` is what the person was shown. */
export async function deleteStatement(scope: TenantScope, args: { documentId: string; actor: string; expectManual: number }, store: FileStore): Promise<{ ok: false; reason: string } | { ok: true; rows: number; fileLeft: boolean; rulesFailed: boolean }> {
  mayManage(scope);
  const { businessId } = scope;
  const { documentId } = args;
  const done = await withAccountLock(scope, documentId, () =>
    scope.db.$transaction(
      async (tx) => {
        const plan = await planDelete(tx, businessId, documentId);
        if (!plan.ok) return plan;
        if (plan.manual !== args.expectManual) return { ok: false as const, reason: "The hand-categorized transactions changed while you were deciding. Look again and confirm." };
        const doc = await tx.statementDocument.findFirstOrThrow({ where: { id: documentId, businessId } });
        const rows = await tx.bankTransaction.findMany({ where: { businessId, statementLine: { documentId } }, select: { id: true, date: true, pairId: true } });
        const ids = rows.map((r) => r.id);

        // what was paired with these rows goes back to being unsorted, unless its month is locked
        const pairs = [...new Set(rows.map((r) => r.pairId).filter((p): p is string => !!p))];
        if (pairs.length) {
          const locked = new Set((await tx.monthSnapshot.findMany({ where: { businessId, status: "LOCKED" }, select: { month: true } })).map((s) => s.month));
          const partners = await tx.bankTransaction.findMany({ where: { businessId, pairId: { in: pairs }, id: { notIn: ids }, categorySource: "PAIR" }, select: { id: true, date: true, isLate: true, adjustmentMonth: true } });
          const free = partners.filter((p) => !isFrozen({ date: day(p.date), isLate: p.isLate, adjustmentMonth: p.adjustmentMonth }, locked)).map((p) => p.id);
          await tx.bankTransaction.updateMany({ where: { businessId, id: { in: free } }, data: { kind: null, categoryId: null, categorySource: "NONE", ruleId: null, pairId: null, reviewStatus: "NEEDS_REVIEW", confirmed: false } });
        }
        const revived = await tx.bankTransaction.findMany({ where: { businessId, supersededById: { in: ids } }, select: { id: true, date: true } });
        await tx.bankTransaction.updateMany({ where: { businessId, id: { in: revived.map((r) => r.id) } }, data: { supersededAt: null, supersededById: null } });
        for (const part of chunks(ids, 500)) {
          await tx.settlement.deleteMany({ where: { businessId, bankTransactionId: { in: part } } });
          await tx.bankTransaction.deleteMany({ where: { businessId, id: { in: part } } });
        }
        await tx.statementLine.deleteMany({ where: { businessId, documentId } });
        await tx.statementDocument.delete({ where: { id: documentId } });
        await tx.auditLog.create({ data: { businessId, actor: args.actor, action: "statement.delete", entity: "StatementDocument", entityId: documentId, payload: { accountId: doc.accountId, rows: ids.length, manualCategorizationsLost: plan.manual } } });
        return { ok: true as const, rows: ids.length, blobKey: doc.blobKey, dates: [...new Set([...rows, ...revived].map((r) => day(r.date)))] };
      },
      { timeout: 60_000, maxWait: 10_000 },
    ),
  );
  if (!done.ok) return done;
  let fileLeft = false;
  if (done.blobKey) await store.delete(done.blobKey).catch(() => void (fileLeft = true));
  return { ok: true, rows: done.rows, fileLeft, rulesFailed: !(await rulesAround(scope, done.dates)) };
}

/**
 * Deletes the original file only: the statements and their transactions stay. A file with several accounts has a copy per
 * statement; all of this business's copies go.
 */
export async function deleteOriginal(scope: TenantScope, args: { documentId: string; actor: string }, store: FileStore, now = new Date()): Promise<void> {
  mayManage(scope);
  const { businessId } = scope;
  const doc = await scope.db.statementDocument.findFirst({ where: { id: args.documentId, businessId }, select: { id: true, sha256: true } });
  if (!doc) throw new StatementError("That statement was not found.");
  const copies = await scope.db.statementDocument.findMany({ where: { businessId, sha256: doc.sha256, blobKey: { not: null } }, select: { id: true, blobKey: true } });
  for (const copy of copies) {
    await store.delete(copy.blobKey!);
    await scope.db.statementDocument.update({ where: { id: copy.id }, data: { blobKey: null, originalDeletedAt: now } });
    await scope.db.auditLog.create({ data: { businessId, actor: args.actor, action: "statement.delete_original", entity: "StatementDocument", entityId: copy.id } });
  }
}

export async function readOriginal(scope: TenantScope, documentId: string, store: FileStore): Promise<{ bytes: Uint8Array; filename: string } | null> {
  mayManage(scope);
  const doc = await scope.db.statementDocument.findFirst({ where: { id: documentId, businessId: scope.businessId }, select: { blobKey: true, periodEnd: true } });
  if (!doc?.blobKey) return null;
  const bytes = await store.get(doc.blobKey);
  return bytes ? { bytes, filename: `statement-${day(doc.periodEnd)}.pdf` } : null;
}
