import { blobStore, StorageNotConfigured } from "@/lib/statements/blob";
import { readOriginal } from "@/lib/statements/service";
import { requireTenantApi } from "@/lib/system/request-tenant";

/** The original PDF, streamed through the app to an owner or admin of its tenant. Never cached, never a public address. */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string; id: string }> }) {
  const { slug, id } = await params;
  const access = await requireTenantApi(slug, "ADMIN");
  if (access instanceof Response) return access;
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const file = await readOriginal(access.scope, id, blobStore);
    if (!file) return Response.json({ error: "not_found" }, { status: 404, headers });
    return new Response(new Uint8Array(file.bytes), {
      headers: { ...headers, "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${file.filename}"`, "X-Content-Type-Options": "nosniff" },
    });
  } catch (e) {
    console.error("statement download failed:", e instanceof Error ? e.name : "unknown");
    return Response.json({ error: e instanceof StorageNotConfigured ? "storage_not_configured" : "download_failed" }, { status: 500, headers });
  }
}
