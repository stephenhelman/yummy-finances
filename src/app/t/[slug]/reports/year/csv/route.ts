import { requireTenantApi } from "@/lib/system/request-tenant";
import { currentMonth, pickYear, yearList } from "@/lib/dates";
import { classificationIsReady } from "@/lib/review/gate";
import { earliestMonth } from "@/lib/report/history";
import { loadYear } from "@/lib/report/load-year";
import { toCsv } from "@/lib/report/year";

export const maxDuration = 120;

/** The full year table as a CSV download. Any member; read-only. */
export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const access = await requireTenantApi((await params).slug, "VIEWER");
  if (access instanceof Response) return access;
  const { business, scope } = access;
  if (!(await classificationIsReady(scope.db, business.id))) return new Response("Transactions haven't been categorized yet.", { status: 409 });
  const years = yearList(await earliestMonth(scope.db, business), currentMonth(new Date(), business.timezone));
  const year = pickYear(new URL(request.url).searchParams.get("year") ?? undefined, years);
  const { table } = await loadYear(scope.db, business, year);
  return new Response(toCsv(table), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${business.slug === "shop" ? "yummy-pnl" : `${business.slug}-${business.type === "PERSONAL" ? "income-spending" : "pnl"}`}-${year}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
