import { NextResponse } from "next/server";
import { requireUserApi } from "@/lib/system/request-user";
import { PlaidConnectInProgressError, abandonLink, createLinkToken, plaidErrorSummary } from "@/lib/plaid";
import { isRedirectUriProblem } from "@/lib/plaid-link";
import { isSameOrigin } from "@/lib/request";

export async function POST(request: Request) {
  const user = await requireUserApi();
  if (user instanceof Response) return user;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });
  try {
    return NextResponse.json({ link_token: await createLinkToken(user.who.userId) });
  } catch (e) {
    if (e instanceof PlaidConnectInProgressError) return NextResponse.json({ error: "connect_in_progress" }, { status: 409 });
    const summary = plaidErrorSummary(e);
    console.error("link-token failed:", summary);
    if (isRedirectUriProblem(summary) || /PLAID_REDIRECT_URI/.test(summary)) return NextResponse.json({ error: "redirect_uri_problem" }, { status: 500 });
    return NextResponse.json({ error: "link_token_failed" }, { status: 500 });
  }
}

/** Link was closed without connecting: free the in-flight slot. */
export async function DELETE(request: Request) {
  const user = await requireUserApi();
  if (user instanceof Response) return user;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });
  await abandonLink(user.who.userId);
  return NextResponse.json({ ok: true });
}
