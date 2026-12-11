import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { MonthSnapshot } from "@/generated/prisma/client";
import { asReport, buildMonthlyReportPayload, buildTestPayload, sendMonthlyReport } from "@/lib/report";
import { buildLiveReport } from "@/lib/report/load";
import { mailReport, type MailTenant } from "@/lib/report/mailer";
import type { CloseDeps, Snapshot } from "@/lib/report/close-month";
import type { FileDeps } from "@/lib/report/file-months";
import { lockMonth, recordDelivery } from "@/lib/snapshots";
import type { TenantMembers } from "@/lib/system/tenant-members";

type Business = MailTenant & { id: string; name: string; timezone: string; salesTaxInRevenue: boolean; reportRecipients: string[] };

type Client = Parameters<typeof buildLiveReport>[0];

const toSnap = (s: MonthSnapshot): Snapshot => ({ month: s.month, status: s.status, dataJson: s.dataJson, emailSentAt: s.emailSentAt });

type Scope = { db: Client & Pick<PrismaClient, "monthSnapshot" | "auditLog">; members: TenantMembers };

/** Wires the close/send orchestration to the database and the Apps Script mailer. */
export function prismaCloseDeps({ db, members }: Scope, business: Business, actor: string, now: () => Date = () => new Date()): CloseDeps {
  const find = (month: string) => db.monthSnapshot.findUnique({ where: { businessId_month: { businessId: business.id, month } } });
  return {
    now,
    timezone: business.timezone,
    liveReport: (month) => buildLiveReport(db, business, month),
    getSnapshot: async (month) => {
      const s = await find(month);
      return s ? toSnap(s) : null;
    },
    lock: async (month, report, inputsHash) => {
      const r = await lockMonth(db, { businessId: business.id, month, data: report as unknown as Prisma.InputJsonValue, inputsHash });
      return { snapshot: toSnap(r.snapshot), created: r.created };
    },
    send: async (snap) => {
      await sendMonthlyReport({ month: snap.month, status: "LOCKED", dataJson: snap.dataJson as never }, business);
    },
    recordSent: async (month, at) => {
      const s = await find(month);
      if (s) await recordDelivery(db, s.id, { emailSentAt: at });
    },
    sendTest: async (month, report) => {
      const stored = asReport(report);
      if (!stored) throw new Error("That month's report is in an older format");
      await mailReport(business, buildTestPayload(stored, business, month, await members.emails(["OWNER"])));
    },
    audit: async (action, payload) => {
      await db.auditLog.create({ data: { businessId: business.id, actor, action, entity: "MonthSnapshot", payload: payload as Prisma.InputJsonValue } });
    },
  };
}

/** The close deps plus "file": write the locked month's tab and the YTD row to the real workbook, with NO email. */
export function prismaFileDeps(scope: Scope, business: Business, actor: string, now?: () => Date): FileDeps {
  return {
    ...prismaCloseDeps(scope, business, actor, now),
    file: async (snap) => {
      const payload = buildMonthlyReportPayload({ month: snap.month, status: "LOCKED", dataJson: snap.dataJson as never }, business);
      await mailReport(business, { ...payload, noEmail: true });
    },
  };
}
