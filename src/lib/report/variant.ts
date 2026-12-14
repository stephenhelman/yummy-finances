// Which report a tenant gets. A PERSONAL tenant gets "Income & spending"; a business gets the accountant's layout, with its
// revenue from Clover (POS), from bank inflows (BANK), or none at all (NONE). Pure: no I/O.

export type IncomeSource = "POS" | "BANK" | "NONE";
export type Layout = "PNL" | "PERSONAL";
/** A report without these (an older snapshot, or an older caller) is the shop's: the accountant's P&L from Clover. */
export type Variant = { layout?: Layout; income?: IncomeSource };
export type TenantKind = { type?: "BUSINESS" | "PERSONAL"; incomeSource?: IncomeSource };

export const variantOf = (t: TenantKind): Required<Variant> => ({ layout: t.type === "PERSONAL" ? "PERSONAL" : "PNL", income: t.incomeSource ?? "POS" });

export function wording(v: Variant) {
  const personal = v.layout === "PERSONAL";
  return {
    title: personal ? "Income & spending" : "Profit and loss",
    income: personal ? "Income" : "Revenue",
    gross: personal ? "Total income" : "Gross Revenue",
    expenses: personal ? "Spending" : "Expenses",
    totalExpenses: personal ? "Total spending" : "Total Expenses",
    net: personal ? "Left over" : "Net Income",
    below: personal ? "Transfers and savings" : "Not part of profit and loss",
    hasIncome: (v.income ?? "POS") !== "NONE",
  };
}
