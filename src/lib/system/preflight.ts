import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { appsScriptVersion } from "@/lib/apps-script";
import { WORKBOOK_SCRIPT_VERSION } from "@/lib/report/mailer";
import { cloverErrorCode, loadClover } from "@/lib/clover/credentials";
import { decrypt, encrypt, hasPreviousKey, probeKey } from "@/lib/crypto";
import { db } from "@/lib/db";
import { getPlaid, plaidErrorSummary } from "@/lib/plaid";
import { buildLinkTokenRequest } from "@/lib/plaid-link";
import { parseRedirectUri } from "@/lib/plaid-config";
import { backfillCompletedAt } from "@/lib/rules/readiness";
import { accessChecks, autoSendCheck, checkEnvVars, rulesReadinessCheck, scrub, tenantsCheck, tokenKeyCheck, type Check } from "@/lib/preflight-env";
import { SHOP_SLUG, listTenants } from "@/lib/tenant";

export type { Check };

/** Runs a check, turning any exception into a scrubbed failure (never a stack trace). */
async function attempt(name: string, env: NodeJS.ProcessEnv, fn: () => Promise<Check | Check[]>): Promise<Check[]> {
  try {
    const r = await fn();
    return Array.isArray(r) ? r : [r];
  } catch (e) {
    const msg = e instanceof Error ? e.message : "unknown error";
    return [{ name, status: "fail", message: scrub(msg, env).slice(0, 300) }];
  }
}

/** `tenant` is whose per-tenant checks to run (default: the shop). Env, database and token checks are global. */
export async function runPreflight(opts: { context: "cli" | "server"; env?: NodeJS.ProcessEnv; tenant?: string }): Promise<Check[]> {
  const env = opts.env ?? process.env;
  const slug = opts.tenant ?? SHOP_SLUG;
  const out: Check[] = [...checkEnvVars(env, opts.context)];
  const has = (n: string) => !!env[n]?.trim();

  // Encryption key
  if (has("ENCRYPTION_KEY")) {
    out.push(
      ...(await attempt("encryption: key", env, async () => {
        const bytes = Buffer.from(env.ENCRYPTION_KEY!, "base64").length;
        if (bytes !== 32) return { name: "encryption: key", status: "fail", message: `decodes to ${bytes} bytes, need 32 (openssl rand -base64 32)` };
        if (decrypt(encrypt("preflight")) !== "preflight") return { name: "encryption: key", status: "fail", message: "round trip failed" };
        return { name: "encryption: key", status: "pass", message: "32 bytes, encrypt/decrypt round trip ok" };
      })),
    );
  }

  // Database + tenants
  let tenantId: string | null = null;
  if (has("DATABASE_URL")) {
    const dbChecks = await attempt("database: reachable", env, async () => {
      await db.$queryRaw`SELECT 1`;
      const tenants = await listTenants(db);
      tenantId = tenants.find((t) => t.slug === slug)?.id ?? null;
      const checks: Check[] = [{ name: "database: reachable", status: "pass", message: "query ok" }, tenantsCheck(tenants.map((t) => t.slug), slug)];
      return checks;
    });
    out.push(...dbChecks);

    if (dbChecks[0]?.status === "pass") {
      out.push(...(await attempt("migrations", env, async () => migrationsCheck())));
      out.push(
        ...(await attempt("rules: classification", env, async () => {
          if (!tenantId) return { name: "rules: classification", status: "info", message: `no tenant "${slug}" yet` };
          return rulesReadinessCheck(await db.rule.count({ where: { businessId: tenantId, active: true } }), await backfillCompletedAt(db, tenantId));
        })),
      );
      out.push(
        ...(await attempt("access: users and memberships", env, async () =>
          accessChecks(await db.user.count({ where: { isPlatformAdmin: true } }), await db.membership.count({ where: { role: "OWNER", business: { slug: SHOP_SLUG } } })),
        )),
      );
      out.push(...(await attempt("encryption: stored bank tokens", env, async () => plaidItemsCheck(env))));
    }
  }

  // Clover: every tenant that takes POS sales needs a working connector; the checked tenant's is also tried live
  if (has("DATABASE_URL") && tenantId) out.push(...(await attempt("clover: POS tenants", env, () => posTenantsCheck())));
  if (has("DATABASE_URL") && tenantId) {
    const id: string = tenantId;
    out.push(...(await attempt("clover: merchant", env, () => cloverChecks(id, slug, env))));
  }

  // Plaid client for the configured environment (builds only; makes no Plaid call)
  if (has("PLAID_CLIENT_ID") && has("PLAID_SECRET") && has("PLAID_ENV")) {
    out.push(
      ...(await attempt("plaid: client", env, async () => {
        const saved = { PLAID_ENV: process.env.PLAID_ENV, ALLOW: process.env.ALLOW_PLAID_PRODUCTION, ID: process.env.PLAID_CLIENT_ID, SECRET: process.env.PLAID_SECRET };
        if (opts.env) Object.assign(process.env, { PLAID_ENV: env.PLAID_ENV, PLAID_REDIRECT_URI: env.PLAID_REDIRECT_URI, ALLOW_PLAID_PRODUCTION: env.ALLOW_PLAID_PRODUCTION, PLAID_CLIENT_ID: env.PLAID_CLIENT_ID, PLAID_SECRET: env.PLAID_SECRET });
        try {
          const { client, env: plaidEnv } = getPlaid();
          const checks: Check[] = [{ name: "plaid: client", status: "pass", message: `builds for ${plaidEnv}` }];
          // Plaid only issues a link token for a redirect_uri that is registered in its Dashboard. Creating
          // one is harmless (no Item exists until a user finishes Link), so it proves the registration.
          const redirectUri = parseRedirectUri(process.env);
          if (redirectUri) {
            try {
              await client.linkTokenCreate(buildLinkTokenRequest({ userId: "preflight", redirectUri }));
              checks.push({ name: "plaid: redirect URI registered", status: "pass", message: "Plaid accepted a link token with it" });
            } catch (e) {
              const summary = plaidErrorSummary(e);
              checks.push({ name: "plaid: redirect URI registered", status: "fail", message: /redirect uri/i.test(summary) ? "not registered in the Plaid Dashboard (Developers > API > Allowed redirect URIs)" : scrub(summary, env).slice(0, 200) });
            }
          }
          return checks;
        } finally {
          if (opts.env) { process.env.PLAID_ENV = saved.PLAID_ENV; process.env.ALLOW_PLAID_PRODUCTION = saved.ALLOW; process.env.PLAID_CLIENT_ID = saved.ID; process.env.PLAID_SECRET = saved.SECRET; }
        }
      })),
    );
  }

  out.push(autoSendCheck(env));
  if (has("DATABASE_URL") && tenantId) {
    out.push(
      ...(await attempt("reports: recipients", env, async () => {
        const without = (await listTenants(db)).filter((t) => t.autoSend && !t.reportRecipients.length).map((t) => t.slug);
        return without.length
          ? { name: "reports: recipients", status: "warn", message: `automatic sending is on but there are no report recipients: ${without.join(", ")}` }
          : { name: "reports: recipients", status: "pass", message: "every business with automatic sending has some" };
      })),
    );
  }

  // Apps Script mailer
  if (has("APPS_SCRIPT_URL") && has("APPS_SCRIPT_SECRET")) {
    out.push(
      ...(await attempt("apps script: ping", env, async () => {
        const version = await appsScriptVersion({ env, timeoutMs: 20_000 });
        return [
          { name: "apps script: ping", status: "pass", message: "web app reachable and accepted the secret" },
          version >= WORKBOOK_SCRIPT_VERSION
            ? { name: "apps script: version", status: "pass", message: `version ${version}` }
            : { name: "apps script: version", status: "warn", message: `version ${version}, older than ${WORKBOOK_SCRIPT_VERSION}: publish apps-script/Code.gs as a new version (apps-script/README.md). Only the shop can send until then.` },
        ];
      })),
    );
  }

  return out;
}

async function cloverChecks(businessId: string, slug: string, env: NodeJS.ProcessEnv): Promise<Check[]> {
  const tenant = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { timezone: true } });
  let clover: Awaited<ReturnType<typeof loadClover>>;
  try {
    clover = await loadClover(db, { id: businessId }, { env });
  } catch (e) {
    if (cloverErrorCode(e) !== "UNREADABLE") throw e;
    return [{ name: "clover: connector", status: "fail", message: (e as Error).message }];
  }
  if (!clover) return [{ name: "clover: connector", status: "info", message: `no POS connected for "${slug}"` }];

  const row = await db.connector.findFirstOrThrow({ where: { businessId, type: "CLOVER" }, select: { credentialsEnc: true } });
  const checks: Check[] = [
    probeKey(row.credentialsEnc) === "current"
      ? { name: "clover: connector", status: "pass", message: "stored credentials decrypt with the current key" }
      : { name: "clover: connector", status: "fail", message: "stored with the PREVIOUS key: run rotate-tokens" },
  ];
  await clover.getMerchant();
  const props = await clover.getMerchantProperties();
  checks.push({ name: "clover: merchant", status: "pass", message: "token reaches /merchants/{mId}" });
  const cloverTz = typeof props.timezone === "string" ? props.timezone : null;
  if (!cloverTz) checks.push({ name: "clover: timezone", status: "fail", message: "properties.timezone missing" });
  else if (cloverTz !== tenant.timezone) checks.push({ name: "clover: timezone", status: "fail", message: `Clover says ${cloverTz} but the "${slug}" Business row says ${tenant.timezone}` });
  else checks.push({ name: "clover: timezone", status: "pass", message: `${cloverTz} matches the Business row` });
  return checks;
}

async function posTenantsCheck(): Promise<Check> {
  const name = "clover: POS tenants";
  const pos = (await listTenants(db)).filter((t) => t.incomeSource === "POS");
  const ok = new Set((await db.connector.findMany({ where: { type: "CLOVER", status: "OK" }, select: { businessId: true } })).map((c) => c.businessId));
  const missing = pos.filter((t) => !ok.has(t.id)).map((t) => t.slug);
  if (missing.length) return { name, status: "fail", message: `no OK connector for: ${missing.join(", ")} (import or fix it: DEPLOY.md)` };
  return { name, status: "pass", message: `${pos.length} with an OK connector` };
}

/** Applied vs on-disk migrations: pending or failed migrations are failures. */
async function migrationsCheck(): Promise<Check[]> {
  const dir = join(process.cwd(), "prisma", "migrations");
  const rows = await db.$queryRaw<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[]>`
    SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"`;
  const applied = new Set(rows.filter((r) => r.finished_at && !r.rolled_back_at).map((r) => r.migration_name));
  const broken = rows.filter((r) => !r.finished_at && !r.rolled_back_at).map((r) => r.migration_name);
  if (broken.length) return [{ name: "migrations", status: "fail", message: `failed/unfinished: ${broken.join(", ")}` }];
  if (!existsSync(dir)) return [{ name: "migrations", status: "warn", message: `${applied.size} applied; migration folders not available here to compare` }];
  const onDisk = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "migration.sql"))).map((d) => d.name);
  const pending = onDisk.filter((m) => !applied.has(m));
  const unknown = [...applied].filter((m) => !onDisk.includes(m));
  if (pending.length) return [{ name: "migrations", status: "fail", message: `pending: ${pending.join(", ")} (run prisma migrate deploy)` }];
  if (unknown.length) return [{ name: "migrations", status: "warn", message: `database has migrations this build doesn't know: ${unknown.join(", ")}` }];
  return [{ name: "migrations", status: "pass", message: `${applied.size} applied, none pending` }];
}

async function plaidItemsCheck(env: NodeJS.ProcessEnv): Promise<Check[]> {
  const items = await db.plaidItem.findMany({ select: { environment: true, accessTokenEnc: true, status: true } });
  const current = env.PLAID_ENV ?? "";
  const checks: Check[] = [tokenKeyCheck(items, current, hasPreviousKey(), probeKey)];
  const mine = items.filter((i) => i.environment === current);
  if (mine.length) {
    const unhealthy = mine.filter((i) => i.status !== "OK").length;
    checks.push({ name: "plaid: stored items", status: unhealthy ? "warn" : "pass", message: `${mine.length} for ${current}${unhealthy ? `, ${unhealthy} not healthy: see the Connections page` : ", status ok"}` });
  }
  return checks;
}
