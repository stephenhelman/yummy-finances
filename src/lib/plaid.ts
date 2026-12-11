import { CountryCode, Configuration, PlaidApi, PlaidEnvironments } from "plaid";
import { encrypt } from "@/lib/crypto";
import { requireEnv } from "@/lib/env";
import { buildLinkTokenRequest } from "@/lib/plaid-link";
import { parseRedirectUri, resolvePlaidEnv, type PlaidEnvName } from "@/lib/plaid-config";
import { PlaidItemUnusableError, unlockItemToken } from "@/lib/plaid-item";
import { classifyErrorCode, classifyItem, defaultIncluded, type ItemHealth } from "@/lib/plaid-health";
import { claimAppLock, releaseAppLock } from "@/lib/system/app-lock";
import type { BankAccess } from "@/lib/system/bank-items";
import type { UserBanks } from "@/lib/system/user-banks";
import {
  PlaidConnectInProgressError,
  PlaidInstitutionAlreadyConnectedError,
  PlaidInstitutionUnknownError,
  connectWith,
  runExclusive,
  type ConnectDeps,
} from "@/lib/plaid-connect";

// SECURITY: never log access tokens, public tokens or raw SDK errors. The SDK's axios errors
// carry the request body (tokens and the client secret); use plaidErrorSummary() instead.

export { PlaidItemUnusableError };

export { PlaidConnectInProgressError, PlaidInstitutionAlreadyConnectedError, PlaidInstitutionUnknownError };

/** The one place a Plaid client is built, so the production guard cannot be bypassed. */
export function getPlaid(): { client: PlaidApi; env: PlaidEnvName } {
  const env = resolvePlaidEnv();
  const client = new PlaidApi(
    new Configuration({
      basePath: PlaidEnvironments[env],
      baseOptions: {
        headers: { "PLAID-CLIENT-ID": requireEnv("PLAID_CLIENT_ID"), "PLAID-SECRET": requireEnv("PLAID_SECRET") },
      },
    }),
  );
  return { client, env };
}

/** Safe, loggable description of a Plaid failure: code and message only. */
export function plaidErrorSummary(e: unknown): string {
  const data = (e as { response?: { data?: { error_code?: string; error_type?: string; error_message?: string } } })?.response?.data;
  if (data?.error_code) return `${data.error_type ?? "PLAID_ERROR"}/${data.error_code}: ${data.error_message ?? ""}`.trim();
  return e instanceof Error ? e.message : "unknown error";
}

// Both locks belong to the PERSON doing the connecting: their user id.
const LINK_STALE = "10 minutes"; // a Link session is open (from link token to exchange or exit)
const EXCHANGE_STALE = "2 minutes"; // a public token is being exchanged and stored

const linkKey = (userId: string) => `plaid-link:${userId}`;
const exchangeLock = (userId: string) => ({ claim: () => claimAppLock(`plaid-exchange:${userId}`, EXCHANGE_STALE), release: () => releaseAppLock(`plaid-exchange:${userId}`) });

/** Link was closed without connecting: free the slot so the next attempt isn't refused. */
export async function abandonLink(userId: string): Promise<void> {
  await releaseAppLock(linkKey(userId));
}

/**
 * Link token for connecting a (further) bank, for this person (Plaid's client_user_id is their user id). Refused while another
 * link or exchange is in flight for them, which also stops a double click from opening two sessions.
 */
export async function createLinkToken(userId: string): Promise<string> {
  const { client } = getPlaid();
  if (!(await claimAppLock(linkKey(userId), LINK_STALE))) throw new PlaidConnectInProgressError();
  try {
    const res = await client.linkTokenCreate(buildLinkTokenRequest({ userId, redirectUri: parseRedirectUri() }));
    return res.data.link_token;
  } catch (e) {
    await releaseAppLock(linkKey(userId));
    throw e;
  }
}

/**
 * Exchanges a Link public_token, stores the encrypted access token and the accounts, all unassigned (the person chooses each
 * account's tenant on /banks). The same login twice is refused, and an Item we can't keep is removed at Plaid so a
 * non-recyclable slot isn't silently orphaned.
 */
export async function connectItem(banks: UserBanks, args: { publicToken: string }) {
  const { userId } = banks;
  const { client, env } = getPlaid();

  const result = await runExclusive(exchangeLock(userId), async () => {
    // Items from before multi-bank have no institutionId yet; learn it so they count as connected.
    for (const legacy of (await banks.list(env)).filter((i) => !i.institutionId)) {
      await checkItemHealth(banks, legacy.id).catch(() => undefined);
    }

    const deps: ConnectDeps<Awaited<ReturnType<UserBanks["createWithAccounts"]>>> = {
      async exchange(token) {
        const r = await client.itemPublicTokenExchange({ public_token: token });
        return { accessToken: r.data.access_token, plaidItemId: r.data.item_id };
      },
      async accounts(accessToken) {
        const r = await client.accountsGet({ access_token: accessToken });
        return { institutionId: r.data.item.institution_id ?? null, accounts: r.data.accounts };
      },
      async institutionName(institutionId) {
        const r = await client.institutionsGetById({ institution_id: institutionId, country_codes: [CountryCode.Us] });
        return r.data.institution.name;
      },
      findSameLogin: (institutionId, accounts) => banks.findSameLogin(env, institutionId, accounts.map((a) => ({ name: a.name, mask: a.mask ?? null, type: a.type }))),
      async create({ plaidItemId, accessToken, institutionId, institutionName, accounts }) {
        return banks.createWithAccounts(
          { plaidItemId, environment: env, accessTokenEnc: encrypt(accessToken), institutionId, institutionName },
          accounts.map((a) => ({ plaidAccountId: a.account_id, name: a.name, mask: a.mask ?? null, type: a.type, subtype: a.subtype ?? null, included: defaultIncluded(a.type) })),
        );
      },
      async remove(accessToken) {
        await client.itemRemove({ access_token: accessToken });
      },
    };
    return connectWith(deps, args.publicToken);
  });
  await abandonLink(userId); // the Link session ended with this exchange (success or refusal)
  return result;
}

/** An Item this access may use, in any environment: someone else's id is as good as no id. */
async function requireItem(banks: BankAccess, itemId: string) {
  const item = await banks.find(itemId);
  if (!item) throw new Error("That bank connection was not found");
  return item;
}

/** One of the Items this access may use, in this environment, or an error if the id is not theirs. */
async function loadItem(banks: BankAccess, env: PlaidEnvName, itemId: string) {
  const item = await banks.find(itemId, env);
  if (!item) throw new Error("That bank connection was not found for this environment");
  return item;
}

/** Link update-mode token for one existing Item (re-authentication). Same production guard. */
export async function createUpdateLinkToken(banks: UserBanks, itemId: string): Promise<string> {
  const { client, env } = getPlaid();
  const item = await loadItem(banks, env, itemId);
  const accessToken = unlockItemToken(item, env);
  const res = await client.linkTokenCreate(buildLinkTokenRequest({ userId: banks.userId, redirectUri: parseRedirectUri(), accessToken }));
  return res.data.link_token;
}

/**
 * Calls /item/get and records the result on the PlaidItem (status, lastErrorCode, lastCheckedAt).
 * A network failure (no Plaid response) is rethrown and leaves the stored status untouched.
 * Called after reconnects now; by sync and cron later.
 */
export async function checkItemHealth(banks: BankAccess, itemId: string, now = new Date()): Promise<ItemHealth> {
  const { client, env } = getPlaid();
  const item = await requireItem(banks, itemId);
  const accessToken = unlockItemToken(item, env); // throws PlaidItemUnusableError for a foreign/undecryptable Item

  let health: ItemHealth;
  let institutionId: string | null = null;
  try {
    const res = await client.itemGet({ access_token: accessToken });
    institutionId = res.data.item.institution_id ?? null;
    health = classifyItem(
      { error: res.data.item.error, consentExpirationTime: res.data.item.consent_expiration_time },
      now,
    );
  } catch (e) {
    const data = (e as { response?: { data?: { error_code?: string; error_message?: string } } })?.response?.data;
    if (!data?.error_code) throw e; // not a Plaid answer: don't guess a status
    health = { status: classifyErrorCode(data.error_code), errorCode: data.error_code, message: data.error_message ?? null };
  }

  await banks.update(item.id, {
      status: health.status,
      lastErrorCode: health.errorCode,
      lastError: health.message,
      lastCheckedAt: now,
      ...(!item.institutionId && institutionId ? { institutionId } : {}), // learn it for Items from before multi-bank
  });
  return health;
}

/**
 * Re-reads accounts from Plaid. New accounts get the type-based default and start UNASSIGNED (no tenant): which books an account
 * belongs to is a person's choice (/banks). Existing accounts get fresh name/mask/type; their `included` flag is only re-derived
 * while the user has never set it. Accounts that disappear at the bank are kept (their history stays).
 */
export async function refreshAccounts(banks: BankAccess, itemId: string): Promise<{ created: number; updated: number }> {
  const { client, env } = getPlaid();
  const item = await requireItem(banks, itemId);
  const res = await client.accountsGet({ access_token: unlockItemToken(item, env) });
  const existing = new Map((await banks.accounts(item.id)).map((a) => [a.plaidAccountId, a]));

  let created = 0, updated = 0;
  for (const a of res.data.accounts) {
    const fields = { name: a.name, mask: a.mask ?? null, type: a.type, subtype: a.subtype ?? null };
    const prev = existing.get(a.account_id);
    if (!prev) {
      await banks.addAccount(item.id, { plaidAccountId: a.account_id, ...fields, included: defaultIncluded(a.type) });
      created++;
    } else {
      await banks.updateAccount(item.id, prev.id, prev.includedSetByUser ? fields : { ...fields, included: defaultIncluded(a.type) });
      updated++;
    }
  }
  return { created, updated };
}

/**
 * After a Link update-mode session: re-check health (the status is whatever Plaid reports, not
 * assumed OK) and refresh accounts, respecting the user's included choices. Only the login's owner gets here.
 */
export async function completeReconnect(banks: UserBanks, itemId: string): Promise<ItemHealth> {
  const { env } = getPlaid();
  const item = await loadItem(banks, env, itemId);
  const health = await checkItemHealth(banks, item.id);
  if (health.status === "OK" || health.status === "PENDING_EXPIRATION") await refreshAccounts(banks, item.id);
  return health;
}
