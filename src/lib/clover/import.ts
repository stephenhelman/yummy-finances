// Moves the environment's Clover credentials into a tenant's Connector, encrypted. Safe to run repeatedly. Returns counts
// only; the token is never logged or returned.
import { CloverClient } from "@/lib/clover/client";
import { apiBase, cloverErrorCode, recordCloverStatus, type ConnectorDb } from "@/lib/clover/credentials";
import { decrypt, encrypt } from "@/lib/crypto";

export class ImportRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRefused";
  }
}

export type ImportCounts = { created: number; updated: number; unchanged: number; verified: number };

/** Run it for the shop: the environment's credentials are the shop's. */
export async function importCloverConnector(
  db: ConnectorDb,
  businessId: string,
  opts: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch } = {},
): Promise<ImportCounts> {
  const env = opts.env ?? process.env;
  const merchantId = env.CLOVER_MERCHANT_ID, token = env.CLOVER_API_TOKEN;
  if (!merchantId || !token) throw new ImportRefused("CLOVER_MERCHANT_ID and CLOVER_API_TOKEN must both be set");
  const counts: ImportCounts = { created: 0, updated: 0, unchanged: 0, verified: 0 };

  const row = await db.connector.findFirst({ where: { businessId, type: "CLOVER" }, select: { id: true, externalId: true, credentialsEnc: true } });
  if (!row) {
    await db.connector.create({ data: { businessId, type: "CLOVER", externalId: merchantId, credentialsEnc: encrypt(token) } });
    counts.created = 1;
  } else {
    // another merchant's sales would be mixed into the rows already stored
    if (row.externalId !== merchantId) throw new ImportRefused("this tenant's connector is for a different merchant id");
    let same = false;
    try {
      same = decrypt(row.credentialsEnc) === token;
    } catch {
      same = false; // unreadable: replace it with the one that works
    }
    if (same) counts.unchanged = 1;
    else {
      await db.connector.updateMany({ where: { businessId, id: row.id }, data: { credentialsEnc: encrypt(token) } });
      counts.updated = 1;
    }
  }

  // Check it against Clover. A failure is recorded, not thrown: the credentials are imported either way.
  try {
    const merchant = await new CloverClient({ baseUrl: apiBase(env), merchantId, token, fetchImpl: opts.fetchImpl }).getMerchant();
    if (typeof merchant.name === "string" && merchant.name) await db.connector.updateMany({ where: { businessId, type: "CLOVER" }, data: { externalName: merchant.name } });
    await recordCloverStatus(db, businessId, null);
    counts.verified = 1;
  } catch (e) {
    await recordCloverStatus(db, businessId, cloverErrorCode(e) ?? "UNREACHABLE");
  }
  return counts;
}
