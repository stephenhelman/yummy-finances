// The one way to get a Clover client: from the tenant's own Connector row. Pass the tenant's client (scope.db), so another
// tenant's row can't be reached whatever id is asked for.
//
// Until step 12 the shop, and only the shop, falls back to CLOVER_MERCHANT_ID / CLOVER_API_TOKEN while it has no row.
import type { PrismaClient } from "@/generated/prisma/client";
import { CloverApiError, CloverClient } from "@/lib/clover/client";
import { decrypt } from "@/lib/crypto";
import { SHOP_SLUG } from "@/lib/tenant";

export type ConnectorDb = Pick<PrismaClient, "connector">;
type TenantRef = { id: string; slug: string };
type Env = Record<string, string | undefined>;

export type CloverSource = "connector" | "env";

/** A Connector row exists but its credentials can't be read. Never falls back: the row is what the tenant set up. */
export class CloverCredentialsError extends Error {
  constructor() {
    super("The stored Clover credentials can't be read with this environment's ENCRYPTION_KEY.");
    this.name = "CloverCredentialsError";
  }
}

export const apiBase = (env: Env = process.env) => env.CLOVER_API_BASE || "https://api.clover.com";

const envFallback = (tenant: TenantRef, env: Env) =>
  tenant.slug === SHOP_SLUG && env.CLOVER_MERCHANT_ID && env.CLOVER_API_TOKEN ? { merchantId: env.CLOVER_MERCHANT_ID, token: env.CLOVER_API_TOKEN } : null;

const HOUR = 3_600_000;
let lastLogged = -Infinity; // per server instance

/** Which credentials this tenant would use, without reading them. null = no POS connected. */
export async function cloverSource(db: ConnectorDb, tenant: TenantRef, env: Env = process.env): Promise<CloverSource | null> {
  const row = await db.connector.findFirst({ where: { businessId: tenant.id, type: "CLOVER" }, select: { id: true } });
  if (row) return "connector";
  return envFallback(tenant, env) ? "env" : null;
}

/** The tenant's Clover client, or null when it has no POS connected. */
export async function loadClover(
  db: ConnectorDb,
  tenant: TenantRef,
  opts: { env?: Env; fetchImpl?: typeof fetch; now?: number } = {},
): Promise<{ client: CloverClient; source: CloverSource } | null> {
  const env = opts.env ?? process.env;
  const make = (merchantId: string, token: string) => new CloverClient({ baseUrl: apiBase(env), merchantId, token, fetchImpl: opts.fetchImpl });

  const row = await db.connector.findFirst({ where: { businessId: tenant.id, type: "CLOVER" }, select: { externalId: true, credentialsEnc: true } });
  if (row) {
    let token: string;
    try {
      token = decrypt(row.credentialsEnc);
    } catch {
      throw new CloverCredentialsError();
    }
    return { client: make(row.externalId, token), source: "connector" };
  }

  const fallback = envFallback(tenant, env);
  if (!fallback) return null;
  const now = opts.now ?? Date.now();
  if (now - lastLogged >= HOUR) {
    lastLogged = now;
    console.warn("Clover: the shop has no Connector yet, using the environment's credentials (import them: DEPLOY.md).");
  }
  return { client: make(fallback.merchantId, fallback.token), source: "env" };
}

/** A code for Connector.lastErrorCode when `error` says something about the connection itself, else null. */
export function cloverErrorCode(error: unknown): string | null {
  if (error instanceof CloverCredentialsError) return "UNREADABLE";
  return error instanceof CloverApiError ? `HTTP_${error.status}` : null;
}

/** Records how the last call went. Does nothing while the tenant has no row. Needs a client that may write. */
export async function recordCloverStatus(db: ConnectorDb, businessId: string, errorCode: string | null, now = new Date()): Promise<void> {
  await db.connector.updateMany({
    where: { businessId, type: "CLOVER" },
    data: { status: errorCode ? "ERROR" : "OK", lastErrorCode: errorCode, lastCheckedAt: now },
  });
}
