"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { tenantPath } from "@/lib/paths";
import { withMessage } from "@/lib/review/gate";
import { blobStore, StorageNotConfigured } from "@/lib/statements/blob";
import { deleteOriginal, deleteStatement, importStatement, StatementError } from "@/lib/statements/service";
import { requireTenant } from "@/lib/system/request-tenant";

const field = (f: FormData, name: string) => String(f.get(name) ?? "");
const safe = (e: unknown, fallback: string) => {
  if (e instanceof StatementError || e instanceof StorageNotConfigured) return e.message;
  console.error("statement action failed:", e instanceof Error ? e.name : "unknown");
  return fallback;
};

export async function importStatementAction(slug: string, formData: FormData): Promise<void> {
  const { business, scope, member } = await requireTenant(slug, "ADMIN");
  const documentId = field(formData, "documentId");
  const page = tenantPath(business.slug, `/statements/${encodeURIComponent(documentId)}`);
  let message: [kind: "notice" | "error", text: string];
  try {
    const r = await importStatement(scope, business.timezone, { documentId, actor: member.actor, confirmed: { last4: formData.get("last4") === "on", differences: field(formData, "differences") } });
    message = r.ok
      ? ["notice", `Imported ${r.imported} transaction${r.imported === 1 ? "" : "s"}; skipped ${r.skipped} the bank connection covers.${r.rulesFailed ? " Sorting them failed; it retries on the next sync." : ""}`]
      : ["error", r.reason];
  } catch (e) {
    message = ["error", safe(e, "The import failed. Nothing was imported.")];
  }
  revalidatePath(tenantPath(business.slug, "/statements"));
  redirect(withMessage(page, ...message));
}

export async function deleteStatementAction(slug: string, formData: FormData): Promise<void> {
  const { business, scope, member } = await requireTenant(slug, "ADMIN");
  const documentId = field(formData, "documentId");
  const list = tenantPath(business.slug, "/statements");
  let failed: string | null = null;
  let notice = "";
  if (formData.get("sure") !== "on") failed = "Tick the box to confirm the deletion.";
  else {
    try {
      const r = await deleteStatement(scope, { documentId, actor: member.actor, expectManual: Number(field(formData, "manual")) }, blobStore);
      if (!r.ok) failed = r.reason;
      else notice = `Deleted the statement and ${r.rows} transaction${r.rows === 1 ? "" : "s"}.${r.fileLeft ? " The stored file could not be removed." : ""}`;
    } catch (e) {
      failed = safe(e, "The deletion failed. Nothing was deleted.");
    }
  }
  revalidatePath(list);
  redirect(failed ? withMessage(`${list}/${encodeURIComponent(documentId)}`, "error", failed) : withMessage(list, "notice", notice));
}

export async function deleteOriginalAction(slug: string, formData: FormData): Promise<void> {
  const { business, scope, member } = await requireTenant(slug, "ADMIN");
  const documentId = field(formData, "documentId");
  const page = tenantPath(business.slug, `/statements/${encodeURIComponent(documentId)}`);
  let message: [kind: "notice" | "error", text: string] = ["notice", "Deleted the original file. The transactions stay."];
  try {
    await deleteOriginal(scope, { documentId, actor: member.actor }, blobStore);
  } catch (e) {
    message = ["error", safe(e, "The file could not be deleted.")];
  }
  revalidatePath(page);
  redirect(withMessage(page, ...message));
}
