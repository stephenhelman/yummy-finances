// The one way a tenant's mail reaches the Apps Script: its report (and so its workbook) and its notices. Sign-in emails are not
// about a tenant and don't come through here.
//   - a PERSONAL tenant sends nothing, ever (the database also keeps it without a workbook or recipients);
//   - any tenant but the shop needs a script that understands workbookName, or its report would land in the shop's workbook;
//   - and it needs a workbook name of its own, for the same reason.
import { appsScriptVersion, callAppsScript, type AppsScriptOptions, type MonthlyReportPayload } from "@/lib/apps-script";
import { SHOP_SLUG } from "@/lib/tenant";

export const WORKBOOK_SCRIPT_VERSION = 2;

export type MailTenant = { slug: string; type: "BUSINESS" | "PERSONAL"; workbookName: string | null };

export class MailRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailRefused";
  }
}

async function assertMayMail(tenant: MailTenant, opts?: AppsScriptOptions): Promise<void> {
  if (tenant.type === "PERSONAL") throw new MailRefused("A personal account sends no reports or notices.");
  if (tenant.slug === SHOP_SLUG) return;
  const version = await appsScriptVersion(opts);
  if (version < WORKBOOK_SCRIPT_VERSION) {
    throw new MailRefused(`The published Apps Script is version ${version}; publish version ${WORKBOOK_SCRIPT_VERSION} or later before sending for "${tenant.slug}" (apps-script/README.md).`);
  }
}

/** Writes the tenant's workbook (and emails the PDF, unless noEmail). A test goes to "<workbook> TEST". */
export async function mailReport(tenant: MailTenant, payload: MonthlyReportPayload, opts?: AppsScriptOptions): Promise<void> {
  await assertMayMail(tenant, opts);
  if (!payload.noEmail && !payload.recipients.length) throw new MailRefused(payload.test ? "This business has no owner to send the test to." : "This business has no report recipients set.");
  const name = tenant.workbookName?.trim();
  if (!name && tenant.slug !== SHOP_SLUG) throw new MailRefused(`"${tenant.slug}" has no report workbook name.`);
  // the shop without one: the script's own default
  await callAppsScript({ type: "monthly_report", ...payload, ...(name ? { workbookName: payload.test ? `${name} TEST` : name } : {}) }, opts);
}

export async function mailNotice(tenant: MailTenant, notice: { to: string[]; subject: string; body: string }, opts?: AppsScriptOptions): Promise<void> {
  await assertMayMail(tenant, opts);
  await callAppsScript({ type: "notice", ...notice }, opts);
}
