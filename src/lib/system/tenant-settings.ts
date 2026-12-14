// A tenant's own Business row: reading it, and the settings a person may change. Business is not on the tenant client, so
// this is the path. Every change needs OWNER or ADMIN and is audited.
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { ensureSystemCategories } from "@/lib/report/system-categories";
import type { IncomeSource } from "@/lib/report/variant";
import { TenantViolation, type TenantContext } from "@/lib/system/tenant-db";
import { cleanText, incomeError, nameError, parsePercent, parseRecipients, timezoneError, workbookError } from "@/lib/tenants/input";

export type SettingsPatch = Partial<{
  name: string;
  incomeSource: string;
  timezone: string;
  /** as typed: commas, spaces or new lines */
  recipients: string;
  workbookName: string;
  autoSend: boolean;
  salesTaxInRevenue: boolean;
  salesTaxExpectedRate: string; // percent
  salesTaxWarnRate: string;
}>;
export type SettingsResult = { ok: true; changed: string[] } | { ok: false; error: string };

const fail = (error: string): SettingsResult => ({ ok: false, error });

export function tenantSettings(ctx: TenantContext, client: PrismaClient = db) {
  const { businessId, role } = ctx;
  if (typeof businessId !== "string" || !businessId) throw new TenantViolation("tenantSettings needs a businessId");
  const get = () => client.business.findUniqueOrThrow({ where: { id: businessId } });
  const writable = () => {
    if (role !== "OWNER" && role !== "ADMIN") throw new TenantViolation("settings: this access is read-only");
  };

  return {
    get,

    /** Once any month is locked, the timezone stays: it decided which month everything in that report fell in. */
    async hasLockedMonth(): Promise<boolean> {
      return !!(await client.monthSnapshot.findFirst({ where: { businessId, status: "LOCKED" }, select: { id: true } }));
    },

    /** Changes what is in the patch and nothing else; every field is refused where the tenant's type doesn't have it. */
    async update(patch: SettingsPatch, actor: string): Promise<SettingsResult> {
      writable();
      try {
        return await client.$transaction(async (tx) => {
          const b = await tx.business.findUniqueOrThrow({ where: { id: businessId } });
          const data: Prisma.BusinessUpdateInput = {};

          if (patch.name !== undefined) {
            const name = cleanText(patch.name);
            const error = nameError(name);
            if (error) return fail(error);
            data.name = name;
          }
          if (patch.incomeSource !== undefined) {
            const error = incomeError(b.type, patch.incomeSource);
            if (error) return fail(error);
            data.incomeSource = patch.incomeSource as IncomeSource;
          }
          if (patch.timezone !== undefined && patch.timezone !== b.timezone) {
            const error = timezoneError(patch.timezone);
            if (error) return fail(error);
            if (await tx.monthSnapshot.findFirst({ where: { businessId, status: "LOCKED" }, select: { id: true } })) return fail("A month is already locked, so the timezone can't be changed any more.");
            data.timezone = patch.timezone;
          }

          if (patch.recipients !== undefined || patch.workbookName !== undefined || patch.autoSend !== undefined) {
            if (b.type === "PERSONAL") return fail("A personal account sends nothing: reports are in the app and as CSV.");
            if (patch.recipients !== undefined) {
              const r = parseRecipients(patch.recipients);
              if (!r.ok) return fail(r.error);
              data.reportRecipients = r.emails;
            }
            if (patch.workbookName !== undefined) {
              const name = cleanText(patch.workbookName) || null;
              const error = workbookError(name);
              if (error) return fail(error);
              data.workbookName = name;
            }
            if (patch.autoSend !== undefined) data.autoSend = patch.autoSend;
            const after = { recipients: (data.reportRecipients as string[] | undefined) ?? b.reportRecipients, workbook: data.workbookName !== undefined ? data.workbookName : b.workbookName };
            if ((data.autoSend ?? b.autoSend) && (!after.recipients.length || !after.workbook)) return fail("Automatic sending needs at least one recipient and a workbook name.");
          }

          const taxFields = patch.salesTaxInRevenue !== undefined || patch.salesTaxExpectedRate !== undefined || patch.salesTaxWarnRate !== undefined;
          if (taxFields) {
            if ((data.incomeSource ?? b.incomeSource) !== "POS") return fail("Sales tax settings are for point-of-sale income only.");
            if (patch.salesTaxInRevenue !== undefined) data.salesTaxInRevenue = patch.salesTaxInRevenue;
            for (const [field, column] of [["salesTaxExpectedRate", "salesTaxExpectedRateBps"], ["salesTaxWarnRate", "salesTaxWarnRateBps"]] as const) {
              const typed = patch[field];
              if (typed === undefined) continue;
              const bps = parsePercent(typed);
              if (bps === undefined) return fail("Type a sales tax rate as a percentage, like 8.25.");
              data[column] = bps;
            }
          }

          const before = b as unknown as Record<string, unknown>;
          const changed = Object.entries(data).filter(([k, v]) => JSON.stringify(before[k]) !== JSON.stringify(v));
          if (!changed.length) return { ok: true as const, changed: [] };
          await tx.business.update({ where: { id: businessId }, data: Object.fromEntries(changed) });

          const income = data.incomeSource as IncomeSource | undefined;
          if (income && income !== b.incomeSource) {
            // only bank income has rules that file deposits as income: switch them off when that stops being so
            if (income !== "BANK") await tx.rule.updateMany({ where: { businessId, kind: "OTHER_INCOME", active: true }, data: { active: false } });
            await ensureSystemCategories(tx, businessId, b.type, income);
          }
          const payload = Object.fromEntries(changed.map(([k, v]) => [k, { from: before[k] ?? null, to: v ?? null }]));
          await tx.auditLog.create({ data: { businessId, actor, action: "business.settings", entity: "Business", entityId: businessId, payload: payload as Prisma.InputJsonValue } });
          return { ok: true as const, changed: changed.map(([k]) => k) };
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return fail("Another business already uses that workbook name.");
        throw e;
      }
    },

    /** Whether reports show sales tax inside revenue. Locked months are never rewritten. Returns false if already so. */
    async setSalesTaxInRevenue(value: boolean, actor: string): Promise<boolean> {
      writable();
      return client.$transaction(async (tx) => {
        // the condition makes the audit entry say what actually changed
        const { count } = await tx.business.updateMany({ where: { id: businessId, salesTaxInRevenue: !value }, data: { salesTaxInRevenue: value } });
        if (count !== 1) return false;
        await tx.auditLog.create({ data: { businessId, actor, action: "business.salesTaxInRevenue", entity: "Business", entityId: businessId, payload: { from: !value, to: value } } });
        return true;
      });
    },
  };
}

export type TenantSettings = ReturnType<typeof tenantSettings>;
