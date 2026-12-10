import type { PrismaClient } from "@/generated/prisma/client";
import { ClassificationPendingError, requireClassification } from "@/lib/rules/readiness";

/** True when classification has been backfilled. Every screen that reads kind / category / review status goes through this. */
export async function classificationIsReady(db: Pick<PrismaClient, "auditLog">, businessId: string): Promise<boolean> {
  try {
    await requireClassification(db, businessId);
    return true;
  } catch (e) {
    if (e instanceof ClassificationPendingError) return false;
    throw e;
  }
}

/** Only paths under `base` (this tenant's pages): stops a forged returnTo from bouncing the browser elsewhere. */
export function safeReturnTo(value: unknown, base: string, fallback: string): string {
  const s = typeof value === "string" ? value : "";
  if (!s.startsWith("/") || s.includes("\\")) return fallback;
  const path = new URL(s, "http://x").pathname; // resolves "..", so it can't climb out of base
  return path === base || path.startsWith(`${base}/`) ? s : fallback;
}

/** returnTo with a one-shot message, replacing any earlier one. */
export function withMessage(path: string, kind: "notice" | "error", message: string): string {
  const u = new URL(path, "http://x");
  u.searchParams.delete("notice");
  u.searchParams.delete("error");
  u.searchParams.set(kind, message.slice(0, 300));
  return `${u.pathname}${u.search}`;
}
