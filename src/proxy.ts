import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { sessionUpgrade } from "@/lib/system/entry";
import { LAST_TENANT_COOKIE } from "@/lib/system/home";
import { SESSION_COOKIE, sessionCookieOptions, signSession, verifySessionToken } from "@/lib/session";

// Optimistic gate only: unauthenticated visitors are redirected to /login.
// Real authorization happens in requireMember() on every tenant page/handler.
// It also gives a cookie from before user ids its id (a page render can't set cookies). Once only per cookie.
/** Remembers the tenant being looked at, only so "/" can go back to it (src/lib/home.ts). */
function rememberTenant(request: NextRequest, response: NextResponse) {
  const slug = /^\/t\/([a-z0-9-]+)(\/|$)/.exec(request.nextUrl.pathname)?.[1];
  if (slug && request.cookies.get(LAST_TENANT_COOKIE)?.value !== slug) response.cookies.set(LAST_TENANT_COOKIE, slug, sessionCookieOptions(365 * 86_400));
}

export async function proxy(request: NextRequest) {
  if (isDevAuthBypass()) {
    const response = NextResponse.next();
    rememberTenant(request, response);
    return response;
  }
  const session = await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value);
  if (!session) return NextResponse.redirect(new URL("/login", request.url));
  const response = NextResponse.next();
  rememberTenant(request, response);
  if (!session.uid) {
    try {
      const upgraded = await sessionUpgrade(session);
      if (upgraded) response.cookies.set(SESSION_COOKIE, await signSession(upgraded), sessionCookieOptions(Math.max(0, upgraded.exp - Math.floor(Date.now() / 1000))));
    } catch {
      // never lock anyone out over this: requireMember() decides access, and the next request tries again
    }
  }
  return response;
}

export const config = {
  matcher: ["/t/:path*", "/plaid/:path*", "/banks/:path*", "/tenants/:path*"],
};
