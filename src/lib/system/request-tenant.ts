// The tenant a web request is about comes from its URL (/t/[slug]/…, /api/t/[slug]/…), or for a server action from the slug
// bound into the form by the page that rendered it. Never from a cookie. Membership is checked on every call.
// `scope` is the only database access the request gets: that tenant, with that role. Cron, release and backfill code does
// NOT use this: it names its tenant itself (jobs-context.ts), because it is not acting for a request.
import { notFound } from "next/navigation";
import type { MembershipRole } from "@/generated/prisma/client";
import { requireMember, requireMemberApi } from "@/lib/system/auth";
import type { Member } from "@/lib/access";
import { db } from "@/lib/db";
import { tenantScope, type TenantScope } from "@/lib/system/scope";
import { findTenant, type Tenant } from "@/lib/tenant";

// An unknown slug goes through the same check against a tenant nobody belongs to, so it answers exactly like a tenant the
// person isn't a member of (and a signed-out visitor is sent to /login either way).
export type RequestTenant = { business: Tenant; member: Member; scope: TenantScope };

const NOBODY = { id: "" } as Tenant;

/** For pages and server actions. A non-member, and an unknown slug, get a 404. */
export async function requireTenant(slug: string, minRole: MembershipRole): Promise<RequestTenant> {
  const business = await findTenant(db, slug);
  const member = await requireMember(business ?? NOBODY, minRole);
  if (!business) notFound(); // only reachable under the local login bypass
  return { business, member, scope: tenantScope({ businessId: business.id, role: member.role }) };
}

/** The same for an API route: a Response (403 low role, 404 not a member) instead of a page. */
export async function requireTenantApi(slug: string, minRole: MembershipRole): Promise<RequestTenant | Response> {
  const business = await findTenant(db, slug);
  const member = await requireMemberApi(business ?? NOBODY, minRole);
  if (member instanceof Response) return member;
  if (!business) return Response.json({ error: "not_found" }, { status: 404 });
  return { business, member, scope: tenantScope({ businessId: business.id, role: member.role }) };
}
