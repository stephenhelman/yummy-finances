import { NextResponse } from "next/server";
import { requireUserApi } from "@/lib/system/request-user";
import { createUpdateLinkToken, plaidErrorSummary } from "@/lib/plaid";
import { PlaidItemUnusableError } from "@/lib/plaid-item";
import { isSameOrigin, itemIdFrom } from "@/lib/request";

// Link update mode for one of the signed-in person's own banks.
export async function POST(request: Request) {
  const user = await requireUserApi();
  if (user instanceof Response) return user;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });
  const itemId = await itemIdFrom(request);
  if (!itemId) return NextResponse.json({ error: "missing_item_id" }, { status: 400 });
  try {
    return NextResponse.json({ link_token: await createUpdateLinkToken(user.banks, itemId) });
  } catch (e) {
    if (e instanceof PlaidItemUnusableError) return NextResponse.json({ error: "item_unusable", code: e.code, message: e.message }, { status: 409 });
    console.error("update link-token failed:", plaidErrorSummary(e));
    return NextResponse.json({ error: "link_token_failed" }, { status: 500 });
  }
}
