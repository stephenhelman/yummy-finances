"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { moveAccount, planMove } from "@/lib/system/move-account";
import { withMessage } from "@/lib/review/gate";
import { requireUser } from "@/lib/system/request-user";

// Moving an account between businesses. Two steps: the picker asks for the move and is taken to a screen that says what it
// costs; that screen's button does it. Both check the person again: a form post can be replayed without the page.

const field = (f: FormData, name: string) => String(f.get(name) ?? "");
const target = (f: FormData) => field(f, "to") || null; // "" = unassigned

export async function askMoveAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  if (!user) redirect("/banks");
  const accountId = field(formData, "accountId");
  const to = target(formData);
  const plan = await planMove(user.who.userId, accountId, to);
  if (!plan.ok) redirect(withMessage("/banks", "error", plan.reason));
  redirect(`/banks/move?account=${encodeURIComponent(accountId)}&to=${encodeURIComponent(to ?? "")}`);
}

export async function confirmMoveAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  if (!user) redirect("/banks");
  const expectManual = Number(field(formData, "manual"));
  if (!Number.isInteger(expectManual) || expectManual < 0) redirect("/banks");
  const result = await moveAccount({ userId: user.who.userId, actor: user.who.actor, accountId: field(formData, "accountId"), toBusinessId: target(formData), expectManual });
  revalidatePath("/banks");
  if (!result.ok) redirect(withMessage("/banks", "error", result.reason));
  const notes = [`Moved ${result.rows} transaction${result.rows === 1 ? "" : "s"}.`];
  if (result.rulesFailed.length) notes.push(`Sorting them into categories failed for ${result.rulesFailed.join(" and ")}; it retries on the next sync.`);
  redirect(withMessage("/banks", "notice", notes.join(" ")));
}
