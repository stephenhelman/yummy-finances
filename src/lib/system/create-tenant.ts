// Creating a tenant, optionally with another one's structure. Not inside any tenant, so it lives here.
//
// Who may: the platform admin, or anyone who is already the OWNER of a tenant. The creator becomes its OWNER, so the owner
// can make their own personal tenant without the platform admin having any membership in it. Someone who was only added
// as an admin or viewer can't create tenants (and so can't use up bank connections on their own).
//
// Copying takes structure only: groups, categories, quick picks and rules that aren't about an account or a person. Never
// accounts, transactions, connectors, members, recipients or anything that was reported.
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { sectionFor } from "@/lib/report/seed-template";
import { ensureSystemCategories } from "@/lib/report/system-categories";
import { markBackfillComplete } from "@/lib/rules/readiness";
import { isCopyableRule } from "@/lib/tenants/copy";
import { cleanText, newTenantError, type NewTenantInput } from "@/lib/tenants/input";

export async function mayCreateTenants(userId: string, client: PrismaClient = db): Promise<boolean> {
  const user = await client.user.findUnique({ where: { id: userId }, select: { isPlatformAdmin: true, memberships: { where: { role: "OWNER" }, select: { id: true }, take: 1 } } });
  return !!user && (user.isPlatformAdmin || user.memberships.length > 0);
}

async function memberOf(client: Pick<PrismaClient, "membership">, userId: string, slug: string) {
  if (!userId || !slug) return null;
  const m = await client.membership.findFirst({ where: { userId, business: { slug } }, select: { business: { select: { id: true, slug: true, name: true, incomeSource: true, type: true } } } });
  return m?.business ?? null;
}

export type CopyChoices = {
  slug: string;
  name: string;
  categories: { id: string; name: string; group: string | null; treatment: string; quickPick: boolean }[];
  rules: { id: string; name: string; categoryId: string | null; income: boolean }[];
};

/** What can be copied from a tenant the person is a member of, or null if they aren't. */
export async function copyChoices(userId: string, slug: string, client: PrismaClient = db): Promise<CopyChoices | null> {
  const source = await memberOf(client, userId, slug);
  if (!source) return null;
  const [categories, rules] = await Promise.all([
    client.category.findMany({ where: { businessId: source.id, archived: false }, include: { group: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    client.rule.findMany({ where: { businessId: source.id, active: true }, orderBy: [{ name: "asc" }] }),
  ]);
  categories.sort((a, b) => (a.group?.sortOrder ?? -1) - (b.group?.sortOrder ?? -1) || a.sortOrder - b.sortOrder);
  return {
    slug: source.slug,
    name: source.name,
    categories: categories.map((c) => ({ id: c.id, name: c.name, group: c.group?.name ?? null, treatment: c.treatment, quickPick: c.quickPickOrder !== null })),
    rules: rules.filter(isCopyableRule).map((r) => ({ id: r.id, name: r.name || r.pattern, categoryId: r.categoryId, income: r.kind === "OTHER_INCOME" })),
  };
}

export type CopyRequest = { from: string; categoryIds: readonly string[]; ruleIds: readonly string[]; quickPicks: boolean };
export type CreateResult = { ok: true; slug: string; id: string; categories: number; rules: number } | { ok: false; error: string };

export async function createTenant(userId: string, actor: string, raw: NewTenantInput, copy: CopyRequest | null, client: PrismaClient = db): Promise<CreateResult> {
  const input = { ...raw, name: cleanText(raw.name), slug: raw.slug.trim().toLowerCase() };
  const error = newTenantError(input);
  if (error) return { ok: false, error };
  if (!(await mayCreateTenants(userId, client))) return { ok: false, error: "Only the platform admin or an owner can create one." };
  const source = copy ? await memberOf(client, userId, copy.from) : null;
  if (copy && !source) return { ok: false, error: "You can only copy from one you belong to." };

  try {
    return await client.$transaction(
      async (tx) => {
        const tax = input.incomeSource === "POS" ? { salesTaxExpectedRateBps: 825, salesTaxWarnRateBps: 850 } : {};
        const business = await tx.business.create({ data: { ...input, ...tax } });
        const businessId = business.id;
        await tx.membership.create({ data: { userId, businessId, role: "OWNER" } });
        const counts = source && copy ? await copyStructure(tx, source.id, businessId, input, copy) : { categories: 0, rules: 0 };
        await ensureSystemCategories(tx, businessId, input.type, input.incomeSource);
        await tx.auditLog.create({
          data: { businessId, actor, action: "business.create", entity: "Business", entityId: businessId, payload: { type: input.type, incomeSource: input.incomeSource, timezone: input.timezone, copiedFrom: source?.id ?? null, ...counts } },
        });
        // nothing to backfill: whatever arrives from here on is classified as it arrives
        await markBackfillComplete(tx, businessId, actor, { rows: 0 });
        return { ok: true as const, slug: business.slug, id: businessId, ...counts };
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: false, error: `The web address name "${input.slug}" is taken.` };
    throw e;
  }
}

async function copyStructure(tx: Prisma.TransactionClient, fromId: string, toId: string, input: NewTenantInput, copy: CopyRequest) {
  const wantedRules = (await tx.rule.findMany({ where: { businessId: fromId, id: { in: [...copy.ruleIds] } } }))
    .filter(isCopyableRule)
    .filter((r) => r.kind !== "OTHER_INCOME" || input.incomeSource === "BANK");
  // a ticked rule brings its category
  const categoryIds = new Set([...copy.categoryIds, ...wantedRules.map((r) => r.categoryId).filter((x): x is string => !!x)]);
  const categories = (await tx.category.findMany({ where: { businessId: fromId, id: { in: [...categoryIds] }, archived: false }, include: { group: true } })).filter(
    (c) => c.treatment !== "PNL_INCOME" || input.incomeSource !== "NONE",
  );

  const groupIds = new Map<string, string>();
  for (const g of categories.map((c) => c.group).filter((g) => !!g)) {
    if (groupIds.has(g.id)) continue;
    groupIds.set(g.id, (await tx.categoryGroup.create({ data: { businessId: toId, name: g.name, sortOrder: g.sortOrder } })).id);
  }

  const idMap = new Map<string, string>();
  for (const c of categories) {
    const made = await tx.category.create({
      data: {
        businessId: toId, name: c.name, key: c.key, groupId: c.groupId ? groupIds.get(c.groupId)! : null, treatment: c.treatment, nonPlKind: c.nonPlKind, section: sectionFor(c.treatment),
        sortOrder: c.sortOrder, showWhenZero: c.showWhenZero, isSystem: c.isSystem, quickPickOrder: copy.quickPicks ? c.quickPickOrder : null,
      },
    });
    idMap.set(c.id, made.id);
  }

  let rules = 0;
  for (const r of wantedRules) {
    if (r.categoryId && !idMap.has(r.categoryId)) continue; // its category is archived, or income with no income here
    await tx.rule.create({
      data: {
        businessId: toId, key: r.key, name: r.name, pattern: r.pattern, matchType: r.matchType, target: r.target, direction: r.direction,
        amountMinCents: r.amountMinCents, amountMaxCents: r.amountMaxCents, kind: r.kind, categoryId: r.categoryId ? idMap.get(r.categoryId)! : null,
        priority: r.priority, confirmed: r.confirmed, source: r.source, note: r.note,
      },
    });
    rules++;
  }
  return { categories: idMap.size, rules };
}
