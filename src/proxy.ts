import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { upgradedSession } from "@/lib/access";
import { db } from "@/lib/db";
import { isDevAuthBypass } from "@/lib/dev-auth";
import { SESSION_COOKIE, sessionCookieOptions, signSession, verifySessionToken } from "@/lib/session";

// Optimistic gate only: unauthenticated visitors are redirected to /login.
// Real authorization happens in requireMember() on every admin page/handler.
// It also gives a cookie from before user ids its id (a page render can't set cookies). Once only per cookie.
export async function proxy(request: NextRequest) {
  if (isDevAuthBypass()) return NextResponse.next();
  const session = await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value);
  if (!session) return NextResponse.redirect(new URL("/login", request.url));
  const response = NextResponse.next();
  if (!session.uid) {
    try {
      const upgraded = await upgradedSession(db, session);
      if (upgraded) response.cookies.set(SESSION_COOKIE, await signSession(upgraded), sessionCookieOptions(Math.max(0, upgraded.exp - Math.floor(Date.now() / 1000))));
    } catch {
      // never lock anyone out over this: requireMember() decides access, and the next request tries again
    }
  }
  return response;
}

export const config = {
  matcher: ["/admin/:path*", "/plaid/:path*"],
};
