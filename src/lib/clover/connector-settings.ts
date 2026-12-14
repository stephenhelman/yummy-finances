// Setting a tenant's Clover connection from its settings page: try what was pasted, then save it encrypted. The token is
// never sent back to the browser, logged or put in the audit log. Pass the tenant's client (scope.db).
import type { PrismaClient } from "@/generated/prisma/client";
import { CloverClient } from "@/lib/clover/client";
import { apiBase, cloverErrorCode } from "@/lib/clover/credentials";
import { decrypt, encrypt } from "@/lib/crypto";

type Db = Pick<PrismaClient, "connector" | "cloverPayment" | "auditLog">;
type Input = { merchantId: string; token: string };
type Opts = { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch };
export type ConnectorResult = { ok: boolean; message: string };

const MERCHANT = /^[A-Za-z0-9]{5,32}$/;

const stored = (db: Db, businessId: string) => db.connector.findFirst({ where: { businessId, type: "CLOVER" }, select: { externalId: true, credentialsEnc: true } });

/** The pasted token, or with none pasted the stored one, for the same merchant only. */
async function resolve(db: Db, businessId: string, input: Input): Promise<{ merchantId: string; token: string } | string> {
  const merchantId = input.merchantId.trim();
  if (!MERCHANT.test(merchantId)) return "Paste the merchant id: letters and numbers only.";
  const token = input.token.trim();
  if (token) return /\s/.test(token) || token.length > 500 ? "That doesn't look like a token." : { merchantId, token };
  const row = await stored(db, businessId);
  if (!row || row.externalId !== merchantId) return "Paste the API token.";
  try {
    return { merchantId, token: decrypt(row.credentialsEnc) };
  } catch {
    return "The stored token can't be read. Paste it again.";
  }
}

async function tryIt(merchantId: string, token: string, opts: Opts): Promise<{ ok: true; name: string | null } | { ok: false; refused: boolean; code: string; message: string }> {
  const client = new CloverClient({ baseUrl: apiBase(opts.env), merchantId, token, fetchImpl: opts.fetchImpl, maxRetries: 1 });
  try {
    const m = await client.getMerchant();
    return { ok: true, name: typeof m.name === "string" && m.name ? m.name : null };
  } catch (e) {
    const code = cloverErrorCode(e) ?? "UNREACHABLE";
    const refused = code === "HTTP_401" || code === "HTTP_403" || code === "HTTP_404";
    return { ok: false, refused, code, message: refused ? "Clover turned that down. Check the merchant id and the token." : "Couldn't reach Clover just now." };
  }
}

export async function testCloverConnector(db: Db, businessId: string, input: Input, opts: Opts = {}): Promise<ConnectorResult> {
  const r = await resolve(db, businessId, input);
  if (typeof r === "string") return { ok: false, message: r };
  const t = await tryIt(r.merchantId, r.token, opts);
  return t.ok ? { ok: true, message: `Connected to ${t.name ?? "Clover"}. Nothing has been saved yet.` } : { ok: false, message: t.message };
}

/** Saves what Clover accepts. What it turns down is not saved, so a mistyped token never replaces a working one. */
export async function saveCloverConnector(db: Db, businessId: string, input: Input, actor: string, opts: Opts = {}): Promise<ConnectorResult> {
  const r = await resolve(db, businessId, input);
  if (typeof r === "string") return { ok: false, message: r };
  const existing = await stored(db, businessId);
  if (existing && existing.externalId !== r.merchantId && (await db.cloverPayment.findFirst({ where: { businessId }, select: { id: true } }))) {
    return { ok: false, message: "Sales from a different merchant are already stored here, so the merchant can't be changed." };
  }
  const t = await tryIt(r.merchantId, r.token, opts);
  if (!t.ok && t.refused) return { ok: false, message: `${t.message} Nothing was saved.` };

  const data = {
    externalId: r.merchantId, externalName: t.ok ? t.name : null, credentialsEnc: encrypt(r.token),
    status: t.ok ? ("OK" as const) : ("UNCHECKED" as const), lastErrorCode: t.ok ? null : t.code, lastCheckedAt: new Date(),
  };
  try {
    await db.connector.upsert({ where: { businessId_type: { businessId, type: "CLOVER" } }, create: { businessId, type: "CLOVER", ...data }, update: data });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") return { ok: false, message: "That merchant is already connected to another business." };
    throw e;
  }
  await db.auditLog.create({ data: { businessId, actor, action: "connector.save", entity: "Connector", payload: { type: "CLOVER", replaced: !!existing, verified: t.ok } } });
  return { ok: true, message: t.ok ? `Saved. Connected to ${t.name ?? "Clover"}.` : "Saved, but Clover couldn't be reached to check it." };
}
