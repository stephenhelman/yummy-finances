import { claimAppLock, releaseAppLock } from "@/lib/system/app-lock";
import { currentMonth } from "@/lib/dates";
import type { BankAccess } from "@/lib/system/bank-items";
import { itemSyncStore } from "@/lib/system/item-sync-store";
import { systemScope } from "@/lib/system/scope";
import { checkItemHealth, getPlaid, plaidErrorSummary, refreshAccounts } from "@/lib/plaid";
import { PlaidItemUnusableError, unlockItemToken } from "@/lib/plaid-item";
import { applyRules, type ApplyResult } from "@/lib/rules/apply";
import { prismaRulesStore } from "@/lib/rules/prisma-store";
import {
  isReportable,
  lateAdjustment,
  mapPlaidTransaction,
  txnChanged,
  type ExistingTxn,
  type LateFields,
  type PlaidTxnInput,
  type TxnRow,
} from "@/lib/plaid/map";

export { isReportable };

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export type PlaidPage = {
  added: PlaidTxnInput[];
  modified: PlaidTxnInput[];
  removed: { transaction_id: string }[];
  next_cursor: string;
  has_more: boolean;
  transactions_update_status?: string;
};
export type FetchPage = (cursor: string) => Promise<PlaidPage>;

type Event = { t: "upsert"; txn: PlaidTxnInput } | { t: "remove"; id: string };

export type CreateRow = TxnRow & { accountId: string; businessId: string | null } & Partial<LateFields>;
export type UpdateRow = { plaidTransactionId: string; row: Omit<TxnRow, "accountPlaidId">; late?: LateFields };
export type WriteOp =
  | { type: "create"; rows: CreateRow[] }
  | { type: "update"; rows: UpdateRow[] }
  | { type: "remove"; rows: { plaidTransactionId: string; late?: LateFields }[]; at: Date }
  | { type: "supersede"; ids: string[]; at: Date }
  | { type: "audit"; entries: { businessId: string; entityId: string; message: string }[] };

/** Persistence seam. Every `apply` call is one atomic DB transaction. The cursor only moves in commitCursor. */
export type AccountRef = { id: string; businessId: string | null }; // businessId null = unassigned
export interface SyncStore {
  accounts(): Promise<Map<string, AccountRef>>; // plaidAccountId -> the account and its tenant
  refreshAccounts(): Promise<void>;
  loadExisting(ids: string[]): Promise<Map<string, ExistingTxn>>;
  /** Locked months of ONE tenant: each account's rows are judged against its own tenant's books. */
  lockedMonths(businessId: string, months: string[]): Promise<Set<string>>;
  apply(op: WriteOp): Promise<void>;
  /**
   * Keeps a transaction from counting twice when the bank connection delivers one that was already imported from a statement
   * (src/lib/system/item-sync-store.ts). `upserted` and `removed` are Plaid ids. Safe to run again. Returns, per tenant, the
   * days of the statement rows that stopped or started counting.
   */
  reconcileStatements(upserted: string[], removed: string[], at: Date): Promise<Map<string, string[]>>;
  commitCursor(cursor: string, at: Date): Promise<void>;
}

export type SyncCounts = {
  apiAdded: number;
  apiModified: number;
  apiRemoved: number;
  created: number;
  updated: number;
  unchanged: number;
  removed: number;
  superseded: number;
  late: number;
  audited: number;
};

/** What a sync did to one tenant's rows. */
export type TenantCounts = Pick<SyncCounts, "created" | "updated" | "unchanged" | "removed" | "superseded" | "late" | "audited">;
const noCounts = (): TenantCounts => ({ created: 0, updated: 0, unchanged: 0, removed: 0, superseded: 0, late: 0, audited: 0 });

export type SyncOutcome =
  | { status: "not_ready" }
  | {
      status: "synced";
      /** Everything the login did, all tenants and unassigned accounts together: for the person who owns it, not for a tenant. */
      counts: SyncCounts;
      /** The same, for each tenant whose accounts were touched (unassigned rows are in no tenant). */
      tenants: Record<string, TenantCounts>;
      pages: number;
      restarts: number;
      nextCursor: string;
      /** Result of categorizing each tenant's new/changed rows (a tenant with nothing changed is absent). */
      rules?: Record<string, ApplyResult>;
      /** Categorizing failed for these tenants. The sync itself succeeded (its cursor is committed); the next sync retries. */
      rulesError?: Record<string, string>;
    };

const MUTATION = "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION";
const MAX_PAGES = 1000;
export const isMutationError = (e: unknown) =>
  (e as { response?: { data?: { error_code?: string } } })?.response?.data?.error_code === MUTATION;

// ---------------------------------------------------------------------------------------------
// 1. Fetch every page of updates (no DB writes happen here)
// ---------------------------------------------------------------------------------------------

type Fetched =
  | { kind: "not_ready" }
  | { kind: "ready"; events: Event[]; nextCursor: string; pages: number; restarts: number; api: { added: number; modified: number; removed: number } };

/**
 * Loops until has_more is false. If the underlying data mutates mid-pagination, everything fetched so
 * far is discarded and the loop restarts from the cursor held at the start (retrying only the failed
 * page is not valid per Plaid).
 */
export async function fetchAllUpdates(fetchPage: FetchPage, startCursor: string, maxRestarts = 3): Promise<Fetched> {
  for (let restarts = 0; ; restarts++) {
    const events: Event[] = [];
    const api = { added: 0, modified: 0, removed: 0 };
    let cursor = startCursor;
    let pages = 0;
    try {
      for (;;) {
        if (++pages > MAX_PAGES) throw new Error("transactions/sync pagination did not terminate");
        const page = await fetchPage(cursor);
        const empty = !page.added.length && !page.modified.length && !page.removed.length;
        if (!page.next_cursor) {
          if (page.has_more) throw new Error("Plaid returned has_more without a cursor");
          if (empty) return { kind: "not_ready" }; // data isn't ready yet: no transactions, empty cursor
        }
        for (const t of page.added) events.push({ t: "upsert", txn: t });
        for (const t of page.modified) events.push({ t: "upsert", txn: t });
        for (const r of page.removed) events.push({ t: "remove", id: r.transaction_id });
        api.added += page.added.length;
        api.modified += page.modified.length;
        api.removed += page.removed.length;
        cursor = page.next_cursor || cursor;
        if (!page.has_more) return { kind: "ready", events, nextCursor: cursor, pages, restarts, api };
      }
    } catch (e) {
      if (isMutationError(e) && restarts < maxRestarts) continue;
      throw e;
    }
  }
}

/** Net effect per transaction id after replaying events in order (e.g. added then removed = removed). */
function collapse(events: Event[]) {
  const last = new Map<string, Event>();
  for (const ev of events) {
    const id = ev.t === "upsert" ? ev.txn.transaction_id : ev.id;
    last.delete(id); // keep insertion order = order of the final event
    last.set(id, ev);
  }
  return [...last.values()];
}

const chunks = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

// ---------------------------------------------------------------------------------------------
// 2. Plan and apply
// ---------------------------------------------------------------------------------------------

/**
 * Fetches all updates, plans the writes, applies them in chunks, and ONLY THEN advances the cursor.
 * Writes are idempotent (create skips duplicates, updates only differ when data differs), so if a
 * chunk fails the cursor stays put and the next run converges to the same state.
 *
 * One login, one cursor, but each row is judged by its own account's tenant: that tenant's locked months and open month decide
 * whether it is a late row, and its rules categorize it. An unassigned account's rows are stored as they are (no tenant, no
 * classification, never late) so the cursor never skips them.
 */
export async function runSync(args: {
  startCursor: string;
  fetchPage: FetchPage;
  store: SyncStore;
  now: Date;
  /** The open month of a tenant's books (its timezone decides). */
  openMonth: (businessId: string) => string | Promise<string>;
  chunkSize?: number;
  maxRestarts?: number;
  /**
   * Called once per affected tenant, after the cursor is committed, with the Plaid ids of every row of theirs this sync created,
   * changed or removed, to categorize them (and re-pair within the 5-day window). A failure here never fails the sync.
   */
  afterCommit?: (businessId: string, plaidTransactionIds: string[], statementDates: string[]) => Promise<ApplyResult>;
}): Promise<SyncOutcome> {
  const { startCursor, fetchPage, store, now } = args;
  const size = args.chunkSize ?? 200;

  const fetched = await fetchAllUpdates(fetchPage, startCursor, args.maxRestarts);
  if (fetched.kind === "not_ready") return { status: "not_ready" };

  const net = collapse(fetched.events);
  const upserts = net.filter((e): e is Extract<Event, { t: "upsert" }> => e.t === "upsert").map((e) => mapPlaidTransaction(e.txn));
  const removeIds = net.filter((e): e is Extract<Event, { t: "remove" }> => e.t === "remove").map((e) => e.id);

  const existing = await store.loadExisting([
    ...new Set([...upserts.map((u) => u.plaidTransactionId), ...removeIds, ...upserts.map((u) => u.pendingTransactionId).filter((x): x is string => !!x)]),
  ]);

  // Every account must be known (FK). A new account at the bank is picked up by one refresh.
  let accounts = await store.accounts();
  if (upserts.some((u) => !accounts.has(u.accountPlaidId))) {
    await store.refreshAccounts();
    accounts = await store.accounts();
    const missing = upserts.find((u) => !accounts.has(u.accountPlaidId));
    if (missing) throw new Error(`Transaction references unknown account ${missing.accountPlaidId}`);
  }
  const tenantOf = (accountPlaidId: string): string | null => accounts.get(accountPlaidId)?.businessId ?? null;

  // The months each tenant's rows touch, and which of them that tenant has locked
  const monthsOf = new Map<string, Set<string>>();
  const touch = (businessId: string | null, month: string) => {
    if (businessId) (monthsOf.get(businessId) ?? monthsOf.set(businessId, new Set()).get(businessId)!).add(month);
  };
  for (const u of upserts) touch(tenantOf(u.accountPlaidId), u.date.slice(0, 7));
  for (const e of existing.values()) touch(tenantOf(e.accountPlaidId), e.date.slice(0, 7));
  const lockedBy = new Map<string, Set<string>>();
  const openBy = new Map<string, string>();
  for (const [businessId, months] of monthsOf) {
    lockedBy.set(businessId, await store.lockedMonths(businessId, [...months]));
    openBy.set(businessId, await args.openMonth(businessId));
  }

  const creates: CreateRow[] = [];
  const updates: (UpdateRow & { businessId: string | null })[] = [];
  const removes: { plaidTransactionId: string; businessId: string | null; late?: LateFields }[] = [];
  const audits: { businessId: string; entityId: string; message: string }[] = [];
  const supersedeIds = new Set<string>();
  const per = new Map<string, TenantCounts>();
  const count = (businessId: string | null, field: keyof TenantCounts, n = 1) => {
    if (businessId) {
      const c = per.get(businessId) ?? per.set(businessId, noCounts()).get(businessId)!;
      c[field] += n;
    }
  };
  let unchanged = 0, late = 0;
  // Pending rows arriving in this same run can be superseded in it too.
  const upsertIds = new Set(upserts.map((u) => u.plaidTransactionId));

  const decide = (businessId: string | null, prev: ExistingTxn | null, next: Parameters<typeof lateAdjustment>[0]["next"], id: string): LateFields | undefined => {
    if (!businessId) return undefined; // unassigned: nobody's month is locked
    const d = lateAdjustment({ existing: prev, next, lockedMonths: lockedBy.get(businessId) ?? new Set(), openMonth: openBy.get(businessId)! });
    if (!d) return undefined;
    if ("audit" in d) {
      audits.push({ businessId, entityId: id, message: d.audit });
      return undefined;
    }
    late++;
    count(businessId, "late");
    return d.late;
  };

  for (const u of upserts) {
    const prev = existing.get(u.plaidTransactionId) ?? null;
    const businessId = tenantOf(u.accountPlaidId);
    if (!prev) {
      const lateFields = decide(businessId, null, u, u.plaidTransactionId);
      creates.push({ ...u, accountId: accounts.get(u.accountPlaidId)!.id, businessId, ...lateFields });
    } else if (txnChanged(prev, u) || prev.removedAt) {
      const lateFields = decide(businessId, prev, u, u.plaidTransactionId);
      const { accountPlaidId: _unused, ...row } = u;
      void _unused;
      updates.push({ plaidTransactionId: u.plaidTransactionId, row, late: lateFields, businessId });
    } else {
      unchanged++;
      count(businessId, "unchanged");
    }
    // A posted row replaces its pending counterpart.
    if (!u.pending && u.pendingTransactionId) {
      const pend = existing.get(u.pendingTransactionId);
      if ((pend && !pend.supersededAt) || (!pend && upsertIds.has(u.pendingTransactionId))) {
        supersedeIds.add(u.pendingTransactionId);
        count(businessId, "superseded");
      }
    }
  }
  for (const id of removeIds) {
    const prev = existing.get(id);
    if (!prev || prev.removedAt) continue; // never seen, or already removed
    const businessId = tenantOf(prev.accountPlaidId);
    removes.push({ plaidTransactionId: id, businessId, late: decide(businessId, prev, "removed", id) });
  }
  for (const c of creates) count(c.businessId, "created");
  for (const u of updates) count(u.businessId, "updated");
  for (const r of removes) count(r.businessId, "removed");
  for (const a of audits) count(a.businessId, "audited");

  // Apply. Order: creates before supersedes (a pending row created in this run can be superseded in it).
  for (const rows of chunks(creates, size)) await store.apply({ type: "create", rows });
  for (const rows of chunks(updates.map(({ businessId: _b, ...u }) => (void _b, u)), Math.min(size, 100))) await store.apply({ type: "update", rows });
  for (const rows of chunks(removes.map(({ businessId: _b, ...r }) => (void _b, r)), Math.min(size, 100))) await store.apply({ type: "remove", rows, at: now });
  for (const ids of chunks([...supersedeIds], size)) await store.apply({ type: "supersede", ids, at: now });
  for (const entries of chunks(audits, size)) await store.apply({ type: "audit", entries });

  const statementDates = await store.reconcileStatements(upserts.filter((u) => !u.pending).map((u) => u.plaidTransactionId), removeIds, now);

  await store.commitCursor(fetched.nextCursor, now); // last, and only after every chunk committed

  // Categorize what changed, once per tenant. The data is already safely stored, so this cannot fail the sync.
  const touched = new Map<string, Set<string>>();
  const mark = (businessId: string | null, id: string) => {
    if (businessId) (touched.get(businessId) ?? touched.set(businessId, new Set()).get(businessId)!).add(id);
  };
  for (const c of creates) mark(c.businessId, c.plaidTransactionId);
  for (const u of updates) mark(u.businessId, u.plaidTransactionId);
  for (const r of removes) mark(r.businessId, r.plaidTransactionId);
  const rules: Record<string, ApplyResult> = {};
  const rulesError: Record<string, string> = {};
  if (args.afterCommit) {
    for (const [businessId, ids] of touched) {
      try {
        rules[businessId] = await args.afterCommit(businessId, [...ids], statementDates.get(businessId) ?? []);
      } catch (e) {
        rulesError[businessId] = e instanceof Error ? e.message : "categorizing failed";
      }
    }
  }

  return {
    status: "synced",
    pages: fetched.pages,
    restarts: fetched.restarts,
    nextCursor: fetched.nextCursor,
    ...(Object.keys(rules).length ? { rules } : {}),
    ...(Object.keys(rulesError).length ? { rulesError } : {}),
    tenants: Object.fromEntries(per),
    counts: {
      apiAdded: fetched.api.added,
      apiModified: fetched.api.modified,
      apiRemoved: fetched.api.removed,
      created: creates.length,
      updated: updates.length,
      unchanged,
      removed: removes.length,
      superseded: supersedeIds.size,
      late,
      audited: audits.length,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 3. The item-level entry point (the database side is src/lib/system/item-sync-store.ts)
// ---------------------------------------------------------------------------------------------

export type ItemSyncResult =
  | { outcome: "skipped"; itemStatus: string; errorCode: string | null; message?: string }
  | { outcome: "not_ready"; itemStatus: string }
  | ({ outcome: "synced"; itemStatus: string } & Extract<SyncOutcome, { status: "synced" }>);

const ITEM_LOCK_STALE = "10 minutes";

/** What a sync of a login did for one tenant: its own rows' counts, and whether sorting its rows into categories failed. */
export function tenantPart(r: Extract<ItemSyncResult, { outcome: "synced" }>, businessId: string): { counts: TenantCounts; rulesError?: string } {
  return { counts: r.tenants[businessId] ?? noCounts(), ...(r.rulesError?.[businessId] ? { rulesError: r.rulesError[businessId] } : {}) };
}

/**
 * One sync per bank login at a time, whoever asks (a person, the monthly job, a script). `banks` is the access of whoever
 * asks (a tenant's, or the login owner's): a login it may not use is "not found", and takes no lock.
 */
export async function syncPlaidItem(access: { banks: BankAccess }, itemId: string, now = new Date()): Promise<ItemSyncResult> {
  const key = `plaid-item:${itemId}`;
  if (!(await access.banks.find(itemId))) throw new Error("That bank connection was not found");
  if (!(await claimAppLock(key, ITEM_LOCK_STALE))) throw new Error("This bank is already being synced. Try again in a minute.");
  try {
    return await syncLockedItem(access.banks, itemId, now);
  } finally {
    await releaseAppLock(key);
  }
}

/**
 * Syncs one Plaid Item. Health is checked first: LOGIN_REQUIRED/ERROR skip the sync. A consent that
 * is merely expiring soon (PENDING_EXPIRATION) still works, so it does not block syncing.
 */
async function syncLockedItem(banks: BankAccess, itemId: string, now: Date): Promise<ItemSyncResult> {
  let health;
  try {
    health = await checkItemHealth(banks, itemId, now);
  } catch (e) {
    // Foreign-environment or undecryptable Item (normal after copying a DB between environments): skip cleanly.
    if (e instanceof PlaidItemUnusableError) return { outcome: "skipped", itemStatus: "UNUSABLE", errorCode: e.code, message: e.message };
    throw e;
  }
  if (health.status === "LOGIN_REQUIRED" || health.status === "ERROR") {
    return { outcome: "skipped", itemStatus: health.status, errorCode: health.errorCode };
  }

  const item = (await banks.find(itemId))!; // checkItemHealth refused anything that is not available here
  const { client, env } = getPlaid();
  const accessToken = unlockItemToken(item, env);

  const fetchPage: FetchPage = async (cursor) => {
    const res = await client.transactionsSync({
      access_token: accessToken,
      cursor: cursor || undefined,
      count: 500,
      options: { include_original_description: true },
    });
    return res.data as unknown as PlaidPage;
  };

  const store = itemSyncStore(item.id, async () => void (await refreshAccounts(banks, item.id)));
  try {
    const out = await runSync({
      startCursor: item.cursor ?? "",
      fetchPage,
      store,
      now,
      openMonth: async (businessId) => currentMonth(now, await store.timezoneOf(businessId)),
      afterCommit: async (businessId, ids, statementDates) => {
        const rules = prismaRulesStore(systemScope(businessId).db, businessId);
        // what a replaced statement row was paired with is looked at again too
        if (statementDates.length) await applyRules(rules, { dates: statementDates });
        return applyRules(rules, { plaidTransactionIds: ids });
      },
    });
    return out.status === "not_ready" ? { outcome: "not_ready", itemStatus: health.status } : { outcome: "synced", itemStatus: health.status, ...out };
  } catch (e) {
    // Never surface the SDK error object (it carries the access token); keep only code and message.
    throw new Error(`Plaid transactions sync failed: ${plaidErrorSummary(e)}`);
  }
}
