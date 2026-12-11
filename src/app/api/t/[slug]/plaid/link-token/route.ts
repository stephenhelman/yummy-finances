import { NextResponse } from "next/server";
import { requireTenantApi } from "@/lib/system/request-tenant";
import { PlaidConnectInProgressError, abandonLink, createLinkToken, lockHolder, plaidErrorSummary } from "@/lib/plaid";
import { isRedirectUriProblem } from "@/lib/plaid-link";
import { isSameOrigin } from "@/lib/request";

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const access = await requireTenantApi((await params).slug, "ADMIN");
  if (access instanceof Response) return access;
  const { scope, member } = access;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });
  try {
    return NextResponse.json({ link_token: await createLinkToken(scope, member.userId) });
  } catch (e) {
    if (e instanceof PlaidConnectInProgressError) return NextResponse.json({ error: "connect_in_progress" }, { status: 409 });
    const summary = plaidErrorSummary(e);
    console.error("link-token failed:", summary);
    if (isRedirectUriProblem(summary) || /PLAID_REDIRECT_URI/.test(summary)) return NextResponse.json({ error: "redirect_uri_problem" }, { status: 500 });
    return NextResponse.json({ error: "link_token_failed" }, { status: 500 });
  }
}

/** Link was closed without connecting: free the in-flight slot. */
export async function DELETE(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const access = await requireTenantApi((await params).slug, "ADMIN");
  if (access instanceof Response) return access;
  const { business, member } = access;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });
  await abandonLink(lockHolder(member.userId, business.id));
  return NextResponse.json({ ok: true });
}
