import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { planMove } from "@/lib/system/move-account";
import { withMessage } from "@/lib/review/gate";
import { requireUser } from "@/lib/system/request-user";
import { confirmMoveAction } from "../actions";

export const metadata: Metadata = { title: "Move an account" };

export default async function MovePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser();
  if (!user) redirect("/banks");
  const sp = await searchParams;
  const accountId = String(sp.account ?? "");
  const to = String(sp.to ?? "") || null;
  const plan = await planMove(user.who.userId, accountId, to);
  if (!plan.ok) redirect(withMessage("/banks", "error", plan.reason));

  const from = plan.from?.name ?? "Unassigned";
  const into = plan.to?.name ?? "Unassigned";
  return (
    <section className="card stack" aria-labelledby="move-h">
      <h1 id="move-h">Move {plan.accountName}?</h1>
      <p>
        {plan.rows} transaction{plan.rows === 1 ? "" : "s"} move from <strong>{from}</strong> to <strong>{into}</strong>, and from now on this account is part of {plan.to ? `${into}'s books` : "nobody's books"}.
      </p>
      <div className={`alert ${plan.manual ? "alert-warn" : "alert-ok"}`} role="status">
        <strong>{plan.manual ? `${plan.manual} category choice${plan.manual === 1 ? "" : "s"} made by hand will be lost` : "No category choices made by hand are lost"}</strong>
        <p className="small">
          Every moved transaction starts again with no category{plan.to ? `, then ${into}'s rules sort what they can; the rest goes to its Review list` : ""}.
          {plan.from ? ` Transfers and card payments in ${from} that were paired with them are paired again among what is left.` : ""}
          {plan.settlements ? ` ${plan.settlements} Clover deposit match${plan.settlements === 1 ? " is" : "es are"} removed.` : ""}
        </p>
      </div>
      <form action={confirmMoveAction} className="row">
        <input type="hidden" name="accountId" value={accountId} />
        <input type="hidden" name="to" value={to ?? ""} />
        <input type="hidden" name="manual" value={plan.manual} />
        <button type="submit" className="btn btn-primary">Move {plan.rows} transaction{plan.rows === 1 ? "" : "s"}</button>
        <Link href="/banks" className="btn btn-secondary">Cancel</Link>
      </form>
    </section>
  );
}
