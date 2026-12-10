import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { MembershipRole } from "@/generated/prisma/client";
import { canSignIn, platformAdmin, resolveAccess, sessionUser, upgradedSession, type Access, type Member } from "@/lib/access";
import { db } from "@/lib/db";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { isMailConfigured } from "@/lib/apps-script";
import { sendLoginEmail } from "@/lib/email";
import { passcodeStatus } from "@/lib/passcode";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  createSessionToken,
  sessionCookieOptions,
  signSession,
  verifySessionToken,
  type Session,
} from "@/lib/session";
import type { Tenant } from "@/lib/tenant";

const TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_TOKENS_PER_WINDOW = 3;
const WINDOW_MS = 10 * 60 * 1000;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Emails a sign-in link if `email` may sign in (src/lib/access.ts). Never reveals whether the
 * address is allowed: callers show the same message either way.
 */
export async function requestMagicLink(rawEmail: string): Promise<void> {
  const email = rawEmail.trim().toLowerCase();
  if (!email || !isMailConfigured() || !(await canSignIn(db, email))) return;

  const recent = await db.loginToken.count({
    where: { email, createdAt: { gt: new Date(Date.now() - WINDOW_MS) } },
  });
  if (recent >= MAX_TOKENS_PER_WINDOW) return;

  const token = randomBytes(32).toString("base64url");
  await db.loginToken.create({
    data: {
      email,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
    },
  });

  const base = process.env.APP_URL ?? "http://localhost:3000";
  const link = `${base}/auth/verify?token=${token}`;
  await sendLoginEmail({ to: email, link, expiresMinutes: TOKEN_TTL_MS / 60_000 });
}

/** Atomically consumes a token. Returns the email on success, else null. */
export async function consumeMagicLink(token: string): Promise<string | null> {
  const row = await db.loginToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.usedAt || row.expiresAt.getTime() <= Date.now()) return null;
  const { count } = await db.loginToken.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (count !== 1 || !(await canSignIn(db, row.email))) return null;
  return row.email;
}

export async function startSession(email: string): Promise<void> {
  const user = await sessionUser(db, { email });
  await setSessionCookie(await createSessionToken(email, Date.now(), undefined, user?.id));
}

/** Same cookie, expiry and signature as a magic-link session; the platform admin's user, attributed as "passcode", no email. */
export async function startPasscodeSession(): Promise<void> {
  const user = await platformAdmin(db);
  await setSessionCookie(await createSessionToken("", Date.now(), "passcode", user?.id));
}

async function setSessionCookie(token: string, maxAge = SESSION_TTL_SECONDS): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, sessionCookieOptions(maxAge));
}

export async function endSession(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

/** Gives an older cookie its user id. Only actions and route handlers may set cookies; pages are upgraded by the proxy. */
async function upgradeCookie(session: Session): Promise<void> {
  const upgraded = await upgradedSession(db, session);
  if (!upgraded) return;
  try {
    await setSessionCookie(await signSession(upgraded), Math.max(0, upgraded.exp - Math.floor(Date.now() / 1000)));
  } catch {
    // rendering a page: cookies are read-only here
  }
}

async function currentAccess(tenant: Tenant, minRole: MembershipRole): Promise<Access> {
  if (isDevAuthBypass()) return bypassAccess(tenant, minRole);
  const session = await verifySessionToken((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session || (session.via === "passcode" && passcodeStatus() !== "enabled")) return { kind: "signed-out" };
  const access = await resolveAccess(db, session, tenant, minRole);
  if (access.kind === "ok") await upgradeCookie(session);
  return access;
}

/** Local development with login turned off (src/lib/dev-auth.ts): acts as the platform admin, or as nobody in particular. */
async function bypassAccess(tenant: Tenant, minRole: MembershipRole): Promise<Access> {
  const admin = await platformAdmin(db);
  const access = admin ? await resolveAccess(db, { email: admin.email }, tenant, minRole) : null;
  if (access?.kind === "ok" || access?.kind === "low-role") return access;
  return { kind: "ok", member: { userId: "dev", email: "dev@localhost", actor: "dev@localhost", role: "OWNER" } };
}

/**
 * The authoritative check for every page and server action (the proxy is only an optimistic redirect): signed in, a member of
 * `tenant`, with at least `minRole`. VIEWER reads; every write asks for ADMIN. `actor` is what to record in the audit log:
 * the email, or "passcode". Route handlers use requireMemberApi.
 */
export async function requireMember(tenant: Tenant, minRole: MembershipRole): Promise<Member> {
  const access = await currentAccess(tenant, minRole);
  if (access.kind === "ok") return access.member;
  if (access.kind === "signed-out") redirect("/login");
  redirect(access.kind === "low-role" ? "/no-access?reason=role" : "/no-access");
}

/** The same for an API route: a signed-in person who isn't allowed gets a 403 instead of a page. */
export async function requireMemberApi(tenant: Tenant, minRole: MembershipRole): Promise<Member | Response> {
  const access = await currentAccess(tenant, minRole);
  if (access.kind === "ok") return access.member;
  if (access.kind === "signed-out") redirect("/login");
  return Response.json({ error: "forbidden" }, { status: 403 });
}
