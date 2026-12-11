import { NextResponse } from "next/server";
import { requireUserApi } from "@/lib/system/request-user";
import { completeReconnect, plaidErrorSummary } from "@/lib/plaid";
import { PlaidItemUnusableError } from "@/lib/plaid-item";
import { isSameOrigin, itemIdFrom } from "@/lib/request";

// Called after a successful Link update-mode session. Update mode does not return a new
// access token, so there is nothing to exchange: we re-check the Item and refresh accounts.
export async function POST(request: Request) {
  const user = await requireUserApi();
  if (user instanceof Response) return user;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });
  const itemId = await itemIdFrom(request);
  if (!itemId) return NextResponse.json({ error: "missing_item_id" }, { status: 400 });
  try {
    const health = await completeReconnect(user.banks, itemId);
    return NextResponse.json({ status: health.status, errorCode: health.errorCode });
  } catch (e) {
    if (e instanceof PlaidItemUnusableError) return NextResponse.json({ error: "item_unusable", code: e.code, message: e.message }, { status: 409 });
    console.error("reconnect failed:", plaidErrorSummary(e));
    return NextResponse.json({ error: "reconnect_failed" }, { status: 500 });
  }
}
