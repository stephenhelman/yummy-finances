import { CountryCode, Configuration, PlaidApi, PlaidEnvironments } from "plaid";
import { encrypt } from "@/lib/crypto";
import { requireEnv } from "@/lib/env";
import { buildLinkTokenRequest } from "@/lib/plaid-link";
import { parseRedirectUri, resolvePlaidEnv, type PlaidEnvName } from "@/lib/plaid-config";
import { PlaidItemUnusableError, unlockItemToken } from "@/lib/plaid-item";
import { classifyErrorCode, classifyItem, defaultIncluded, type ItemHealth } from "@/lib/plaid-health";
import { claimAppLock, releaseAppLock } from "@/lib/system/app-lock";
import type { TenantScope } from "@/lib/system/scope";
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

// Both locks belong to the PERSON doing the connecting, not to a tenant. `holder` is their user id; without one (a script,
// the local login bypass) the tenant stands in.
export const lockHolder = (userId: string | null | undefined, businessId: string) => userId ?? `tenant:${businessId}`;
const LINK_STALE = "10 minutes"; // a Link session is open (from link token to exchange or exit)
const EXCHANGE_STALE = "2 minutes"; // a public token is being exchanged and stored

const linkKey = (holder: string) => `plaid-link:${holder}`;
const exchangeLock = (holder: string) => ({ claim: () => claimAppLock(`plaid-exchange:${holder}`, EXCHANGE_STALE), release: () => releaseAppLock(`plaid-exchange:${holder}`) });

/** Link was closed without connecting: free the slot so the next attempt isn't refused. */
export async function abandonLink(holder: string): Promise<void> {
  await releaseAppLock(linkKey(holder));
}

/**
 * Link token for connecting a (further) bank. Refused while another link or exchange is in flight,
 * which also stops a double click from opening two sessions. Duplicate banks can't be known until
 * the user picks one in Link, so that check happens at exchange.
 */
export async function createLinkToken(scope: TenantScope, userId: string | null = null): Promise<string> {
  const { businessId } = scope;
  const { client } = getPlaid();
  const holder = lockHolder(userId, businessId);
  if (!(await claimAppLock(linkKey(holder), LINK_STALE))) throw new PlaidConnectInProgressError();
  try {
    const res = await client.linkTokenCreate(buildLinkTokenRequest({ userId: businessId, redirectUri: parseRedirectUri() }));
    return res.data.link_token;
  } catch (e) {
    await releaseAppLock(linkKey(holder));
    throw e;
  }
}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002" || /unique constraint/i.test((e as Error)?.message ?? "");

/**
 * Exchanges a Link public_token, stores the encrypted access token and the accounts. A bank that is
 * already connected is refused, and an Item we can't keep is removed at Plaid so a non-recyclable
 * slot isn't silently orphaned. `hintInstitutionId` is Link's own report of the chosen bank.
 */
export async function connectItem(scope: TenantScope, args: { publicToken: string; hintInstitutionId?: string | null; ownerUserId?: string | null }) {
  const { publicToken, hintInstitutionId, ownerUserId = null } = args;
  const { businessId } = scope;
  const { client, env } = getPlaid();

  const result = await runExclusive(exchangeLock(lockHolder(ownerUserId, businessId)), async () => {
    // Items from before multi-bank have no institutionId yet; learn it so they count as connected.
    for (const legacy of (await scope.banks.list(env)).filter((i) => !i.institutionId)) {
      await checkItemHealth(scope, legacy.id).catch(() => undefined);
    }

    const deps: ConnectDeps<Awaited<ReturnType<TenantScope["banks"]["createWithAccounts"]>>> = {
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
      findByInstitution: (institutionId) => scope.banks.findByInstitution(env, institutionId),
      async create({ plaidItemId, accessToken, institutionId, institutionName, accounts }) {
        try {
          return await scope.banks.createWithAccounts(
            { ownerUserId, plaidItemId, environment: env, accessTokenEnc: encrypt(accessToken), institutionId, institutionName, status: "OK" },
            accounts.map((a) => ({
              plaidAccountId: a.account_id,
              name: a.name,
              mask: a.mask ?? null,
              type: a.type,
              subtype: a.subtype ?? null,
              included: defaultIncluded(a.type),
            })),
          );
        } catch (e) {
          if (isUniqueViolation(e)) throw new PlaidInstitutionAlreadyConnectedError(institutionName);
          throw e;
        }
      },
      async remove(accessToken) {
        await client.itemRemove({ access_token: accessToken });
      },
    };
    return connectWith(deps, publicToken, hintInstitutionId);
  });
  await abandonLink(lockHolder(ownerUserId, businessId)); // the Link session ended with this exchange (success or refusal)
  return result;
}

/** This tenant's Item, in any environment: another tenant's id is as good as no id. */
async function requireItem(scope: TenantScope, itemId: string) {
  const item = await scope.banks.find(itemId);
  if (!item) throw new Error("That bank connection was not found");
  return item;
}

/** One of the business's Items in this environment, or an error if the id is not theirs. */
async function loadItem(scope: TenantScope, env: PlaidEnvName, itemId: string) {
  const item = await scope.banks.find(itemId, env);
  if (!item) throw new Error("That bank connection was not found for this environment");
  return item;
}

/** Link update-mode token for one existing Item (re-authentication). Same production guard. */
export async function createUpdateLinkToken(scope: TenantScope, itemId: string): Promise<string> {
  const { client, env } = getPlaid();
  const item = await loadItem(scope, env, itemId);
  const accessToken = unlockItemToken(item, env);
  const res = await client.linkTokenCreate(buildLinkTokenRequest({ userId: scope.businessId, redirectUri: parseRedirectUri(), accessToken }));
  return res.data.link_token;
}

/**
 * Calls /item/get and records the result on the PlaidItem (status, lastErrorCode, lastCheckedAt).
 * A network failure (no Plaid response) is rethrown and leaves the stored status untouched.
 * Called after reconnects now; by sync and cron later.
 */
export async function checkItemHealth(scope: TenantScope, itemId: string, now = new Date()): Promise<ItemHealth> {
  const { client, env } = getPlaid();
  const item = await requireItem(scope, itemId);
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

  await scope.banks.update(item.id, {
      status: health.status,
      lastErrorCode: health.errorCode,
      lastError: health.message,
      lastCheckedAt: now,
      ...(!item.institutionId && institutionId ? { institutionId } : {}), // learn it for Items from before multi-bank
  });
  return health;
}

/**
 * Re-reads accounts from Plaid. New accounts get the type-based default. Existing accounts get
 * fresh name/mask/type; their `included` flag is only re-derived while the user has never set
 * it. Accounts that disappear at the bank are kept (their history stays).
 */
export async function refreshAccounts(scope: TenantScope, itemId: string): Promise<{ created: number; updated: number }> {
  const { client, env } = getPlaid();
  const item = await requireItem(scope, itemId);
  const res = await client.accountsGet({ access_token: unlockItemToken(item, env) });
  const existing = new Map((await scope.db.bankAccount.findMany({ where: { plaidItemId: item.id } })).map((a) => [a.plaidAccountId, a]));

  let created = 0, updated = 0;
  for (const a of res.data.accounts) {
    const fields = { name: a.name, mask: a.mask ?? null, type: a.type, subtype: a.subtype ?? null };
    const prev = existing.get(a.account_id);
    if (!prev) {
      await scope.db.bankAccount.create({
        data: { businessId: item.businessId, plaidItemId: item.id, plaidAccountId: a.account_id, ...fields, included: defaultIncluded(a.type) },
      });
      created++;
    } else {
      await scope.db.bankAccount.update({
        where: { id: prev.id },
        data: prev.includedSetByUser ? fields : { ...fields, included: defaultIncluded(a.type) },
      });
      updated++;
    }
  }
  return { created, updated };
}

/**
 * After a Link update-mode session: re-check health (the status is whatever Plaid reports, not
 * assumed OK) and refresh accounts, respecting the user's included choices.
 */
export async function completeReconnect(scope: TenantScope, itemId: string, by?: { userId: string | null; actor: string }): Promise<ItemHealth> {
  const { env } = getPlaid();
  const item = await loadItem(scope, env, itemId);
  const health = await checkItemHealth(scope, item.id);
  if (health.status === "OK" || health.status === "PENDING_EXPIRATION") {
    // whoever just signed in at the bank
    if (by?.userId) await scope.banks.claimOwner(item.id, by.userId, by.actor);
    await refreshAccounts(scope, item.id);
  }
  return health;
}
