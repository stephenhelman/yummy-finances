import { NextResponse } from "next/server";
import { requireUserApi } from "@/lib/system/request-user";
import { PlaidConnectInProgressError, PlaidInstitutionAlreadyConnectedError, connectItem, plaidErrorSummary } from "@/lib/plaid";
import { isSameOrigin } from "@/lib/request";

export async function POST(request: Request) {
  const user = await requireUserApi();
  if (user instanceof Response) return user;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });
  const body = (await request.json().catch(() => null)) as { public_token?: unknown } | null;
  if (typeof body?.public_token !== "string" || !body.public_token) {
    return NextResponse.json({ error: "missing_public_token" }, { status: 400 });
  }
  try {
    const item = await connectItem(user.banks, { publicToken: body.public_token });
    return NextResponse.json({ ok: true, institution: item.institutionName });
  } catch (e) {
    if (e instanceof PlaidInstitutionAlreadyConnectedError) return NextResponse.json({ error: "institution_already_connected", institution: e.institutionName }, { status: 409 });
    if (e instanceof PlaidConnectInProgressError) return NextResponse.json({ error: "connect_in_progress" }, { status: 409 });
    console.error("exchange failed:", plaidErrorSummary(e));
    return NextResponse.json({ error: "exchange_failed" }, { status: 500 });
  }
}
