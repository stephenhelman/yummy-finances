// The one way to get a Clover client: from the tenant's own Connector row. Pass the tenant's client (scope.db), so another
// tenant's row can't be reached whatever id is asked for.
// There is no other source: the environment's CLOVER_MERCHANT_ID / CLOVER_API_TOKEN are read only by the import (import.ts).
import type { PrismaClient } from "@/generated/prisma/client";
import { CloverApiError, CloverClient } from "@/lib/clover/client";
import { decrypt } from "@/lib/crypto";

export type ConnectorDb = Pick<PrismaClient, "connector">;
type TenantRef = { id: string };
type Env = Record<string, string | undefined>;

/** A Connector row exists but its credentials can't be read. */
export class CloverCredentialsError extends Error {
  constructor() {
    super("The stored Clover credentials can't be read with this environment's ENCRYPTION_KEY.");
    this.name = "CloverCredentialsError";
  }
}

export const apiBase = (env: Env = process.env) => env.CLOVER_API_BASE || "https://api.clover.com";

/** Whether the tenant has a POS connected, without reading the credentials. */
export async function hasPos(db: ConnectorDb, tenant: TenantRef): Promise<boolean> {
  return (await db.connector.findFirst({ where: { businessId: tenant.id, type: "CLOVER" }, select: { id: true } })) !== null;
}

/** The tenant's Clover client, or null when it has no POS connected. */
export async function loadClover(db: ConnectorDb, tenant: TenantRef, opts: { env?: Env; fetchImpl?: typeof fetch } = {}): Promise<CloverClient | null> {
  const row = await db.connector.findFirst({ where: { businessId: tenant.id, type: "CLOVER" }, select: { externalId: true, credentialsEnc: true } });
  if (!row) return null;
  let token: string;
  try {
    token = decrypt(row.credentialsEnc);
  } catch {
    throw new CloverCredentialsError();
  }
  return new CloverClient({ baseUrl: apiBase(opts.env), merchantId: row.externalId, token, fetchImpl: opts.fetchImpl });
}

/** A code for Connector.lastErrorCode when `error` says something about the connection itself, else null. */
export function cloverErrorCode(error: unknown): string | null {
  if (error instanceof CloverCredentialsError) return "UNREADABLE";
  if (!(error instanceof CloverApiError)) return null;
  return error.status ? `HTTP_${error.status}` : "UNREACHABLE";
}

/** Only Clover turning the token down, or a token we can't read, says the connection itself is broken. */
const BROKEN = new Set(["HTTP_401", "HTTP_403", "UNREADABLE"]);

/**
 * Records how the last call went. A timeout or a server error is noted in lastErrorCode and leaves the status as it was: a
 * Clover blip must not fail preflight. Does nothing while the tenant has no row. Needs a client that may write.
 */
export async function recordCloverStatus(db: ConnectorDb, businessId: string, errorCode: string | null, now = new Date()): Promise<void> {
  const status = errorCode === null ? ("OK" as const) : BROKEN.has(errorCode) ? ("ERROR" as const) : undefined;
  await db.connector.updateMany({ where: { businessId, type: "CLOVER" }, data: { status, lastErrorCode: errorCode, lastCheckedAt: now } });
}
