// The tenant a web request is about comes from its URL (/t/[slug]/…, /api/t/[slug]/…), or for a server action from the slug
// bound into the form by the page that rendered it. Never from a cookie. Membership is checked on every call.
// Cron, release and backfill code does NOT use this: it names the shop itself, because it is not acting for a request.
import { notFound } from "next/navigation";
import type { MembershipRole } from "@/generated/prisma/client";
import { requireMember, requireMemberApi } from "@/lib/auth";
import type { Member } from "@/lib/access";
import { db } from "@/lib/db";
import { findTenant, type Tenant } from "@/lib/tenant";

// An unknown slug goes through the same check against a tenant nobody belongs to, so it answers exactly like a tenant the
// person isn't a member of (and a signed-out visitor is sent to /login either way).
const NOBODY = { id: "" } as Tenant;

/** For pages and server actions. A non-member, and an unknown slug, get a 404. */
export async function requireTenant(slug: string, minRole: MembershipRole): Promise<{ business: Tenant; member: Member }> {
  const business = await findTenant(db, slug);
  const member = await requireMember(business ?? NOBODY, minRole);
  if (!business) notFound(); // only reachable under the local login bypass
  return { business, member };
}

/** The same for an API route: a Response (403 low role, 404 not a member) instead of a page. */
export async function requireTenantApi(slug: string, minRole: MembershipRole): Promise<{ business: Tenant; member: Member } | Response> {
  const business = await findTenant(db, slug);
  const member = await requireMemberApi(business ?? NOBODY, minRole);
  if (member instanceof Response) return member;
  if (!business) return Response.json({ error: "not_found" }, { status: 404 });
  return { business, member };
}
