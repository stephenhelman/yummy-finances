// The categories every new tenant gets, whatever else it starts with: somewhere for transfers, card payments and the
// owner's own money (or a person's equivalents) to go, so they never sit in Uncategorized, and somewhere for income when
// the tenant has any. Found by `key`, so renaming and moving them is fine. Idempotent: what is already there is left alone.
import type { PrismaClient } from "@/generated/prisma/client";
import { sectionFor } from "@/lib/report/seed-template";
import { GROUPS, KEY, type CategoryTreatment } from "@/lib/report/template";
import type { IncomeSource } from "@/lib/report/variant";
import type { Kind } from "@/lib/rules/types";

export type SystemCategory = { key: string; name: string; group: string | null; treatment: CategoryTreatment; nonPlKind?: Kind; quickPick?: number };

export const PERSONAL_GROUP = "Transfers and savings";

export function systemCategories(type: "BUSINESS" | "PERSONAL", income: IncomeSource): SystemCategory[] {
  const personal = type === "PERSONAL";
  const below = personal ? PERSONAL_GROUP : GROUPS.OTHER;
  const list: SystemCategory[] = [
    { key: KEY.OTHER_TRANSFERS, name: personal ? "Transfers and Savings" : "Other Transfers", group: below, treatment: "NON_PL", nonPlKind: "INTERNAL_TRANSFER" },
    { key: KEY.PAYMENTS, name: personal ? "Card and Loan Payments" : "Payments", group: below, treatment: "NON_PL", nonPlKind: "CARD_PAYMENT" },
    { key: KEY.PERSONAL_MISC, name: personal ? "Family and Friends" : "Owner Draws and Contributions", group: personal ? PERSONAL_GROUP : GROUPS.PERSONAL, treatment: "PERSONAL" },
  ];
  if (!personal && income === "POS") list.push({ key: KEY.SALES_TAX, name: "Sales Tax", group: GROUPS.OTHER, treatment: "NON_PL", nonPlKind: "SALES_TAX_REMITTANCE" });
  if (income !== "NONE") list.push({ key: KEY.OTHER_INCOME, name: !personal && income === "POS" ? "Other Income" : "Income", group: null, treatment: "PNL_INCOME", quickPick: income === "BANK" ? 1 : undefined });
  return list;
}

const GROUP_SORT: Record<string, number> = { [GROUPS.OTHER]: 800, [GROUPS.PERSONAL]: 810, [PERSONAL_GROUP]: 800 };

type Client = Pick<PrismaClient, "category" | "categoryGroup">;

export async function ensureSystemCategories(client: Client, businessId: string, type: "BUSINESS" | "PERSONAL", income: IncomeSource): Promise<number> {
  let created = 0;
  for (const [i, t] of systemCategories(type, income).entries()) {
    if (await client.category.findFirst({ where: { businessId, key: t.key }, select: { id: true } })) continue;
    const same = await client.category.findFirst({ where: { businessId, name: { equals: t.name, mode: "insensitive" } } });
    if (same && !same.key && same.treatment === t.treatment && same.nonPlKind === (t.nonPlKind ?? null)) {
      await client.category.update({ where: { id: same.id }, data: { key: t.key, isSystem: true, archived: false } });
      continue;
    }
    let groupId: string | null = null;
    if (t.group) {
      const group = await client.categoryGroup.findFirst({ where: { businessId, name: t.group } });
      groupId = (group ?? (await client.categoryGroup.create({ data: { businessId, name: t.group, sortOrder: GROUP_SORT[t.group] } }))).id;
    }
    const quickPickTaken = t.quickPick !== undefined && !!(await client.category.findFirst({ where: { businessId, quickPickOrder: t.quickPick }, select: { id: true } }));
    await client.category.create({
      data: {
        businessId, key: t.key, name: same ? `${t.name} (system)` : t.name, groupId, treatment: t.treatment, nonPlKind: t.nonPlKind ?? null, section: sectionFor(t.treatment),
        sortOrder: 1000 + i, isSystem: true, showWhenZero: true, quickPickOrder: quickPickTaken ? null : t.quickPick ?? null,
      },
    });
    created++;
  }
  return created;
}
