import { NextResponse } from "next/server";
import { tenantPath } from "@/lib/paths";
import { isSameOrigin } from "@/lib/request";
import { withMessage } from "@/lib/review/gate";
import { blobStore, StorageNotConfigured } from "@/lib/statements/blob";
import { MAX_BYTES, StatementError, uploadStatement } from "@/lib/statements/service";
import { requireTenantApi } from "@/lib/system/request-tenant";

// The upload: stored privately and parsed in this request, then the saved preview. Nothing about the file is logged.
export const maxDuration = 60;

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const access = await requireTenantApi((await params).slug, "ADMIN");
  if (access instanceof Response) return access;
  const { business, scope, member } = access;
  if (!isSameOrigin(request)) return NextResponse.json({ error: "bad_origin" }, { status: 403 });

  const page = tenantPath(business.slug, "/statements");
  const back = (to: string) => NextResponse.redirect(new URL(to, request.url), 303);
  const refuse = (message: string) => back(withMessage(page, "error", message));
  // the form adds a little around the file
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES + 64 * 1024) return refuse("That file is over 4 MB.");

  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !file.size) return refuse("Choose a PDF to upload.");
    const { id, existing } = await uploadStatement(scope, { accountId: String(form.get("accountId") ?? ""), bytes: new Uint8Array(await file.arrayBuffer()), userId: member.userId, actor: member.actor }, blobStore);
    return back(existing ? withMessage(`${page}/${id}`, "notice", "This file was already uploaded. Here is its preview.") : `${page}/${id}`);
  } catch (e) {
    if (e instanceof StatementError || e instanceof StorageNotConfigured) return refuse(e.message);
    console.error("statement upload failed:", e instanceof Error ? e.name : "unknown");
    return refuse("The upload failed. Nothing was saved.");
  }
}
