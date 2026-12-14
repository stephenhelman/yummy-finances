// What a person may type about a tenant: creating one and changing its settings. Pure, so every refusal is testable.
import { isValidTimezone } from "@/lib/dates";
import type { IncomeSource } from "@/lib/report/variant";

export type TenantType = "BUSINESS" | "PERSONAL";
export const INCOME_LABELS: Record<IncomeSource, string> = { POS: "Point of sale (Clover)", BANK: "Deposits into the bank", NONE: "No income (expenses only)" };
export const incomeChoices = (type: TenantType): IncomeSource[] => (type === "PERSONAL" ? ["BANK", "NONE"] : ["POS", "BANK", "NONE"]);

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export const cleanText = (s: string) => s.replace(/\s+/g, " ").trim();
export const isEmail = (s: string) => s.length <= 200 && EMAIL.test(s);

export function nameError(name: string): string | null {
  if (!name) return "Give it a name.";
  return name.length > 80 ? "That name is too long." : null;
}

export function slugError(slug: string): string | null {
  if (slug.length > 40 || !SLUG.test(slug)) return "The web address name is lowercase letters and numbers, with dashes between words (up to 40).";
  return null;
}

export function incomeError(type: TenantType, income: string): string | null {
  return (incomeChoices(type) as string[]).includes(income) ? null : "Choose where the income comes from.";
}

export const timezoneError = (tz: string): string | null => (tz && isValidTimezone(tz) ? null : "Choose a timezone from the list.");

export type NewTenantInput = { name: string; slug: string; type: TenantType; incomeSource: IncomeSource; timezone: string };

export function newTenantError(input: NewTenantInput): string | null {
  if (input.type !== "BUSINESS" && input.type !== "PERSONAL") return "Choose business or personal.";
  return nameError(input.name) ?? slugError(input.slug) ?? incomeError(input.type, input.incomeSource) ?? timezoneError(input.timezone);
}

/** Addresses typed with commas, spaces or new lines; lowercased and de-duplicated. */
export function parseRecipients(text: string): { ok: true; emails: string[] } | { ok: false; error: string } {
  const emails = [...new Set(text.split(/[\s,;]+/).filter(Boolean).map((e) => e.toLowerCase()))];
  const bad = emails.find((e) => !isEmail(e));
  if (bad) return { ok: false, error: `"${bad}" is not an email address.` };
  return emails.length > 10 ? { ok: false, error: "Up to 10 recipients." } : { ok: true, emails };
}

export function workbookError(name: string | null): string | null {
  if (!name) return null;
  if (name.length > 80) return "That workbook name is too long.";
  return / TEST *$/i.test(name) ? 'A workbook name can\'t end in " TEST": test reports are written there.' : null;
}

/** "8.25" -> 825 basis points; "" -> null (no warning). undefined = not a percentage. */
export function parsePercent(text: string): number | null | undefined {
  const s = text.trim().replace(/%$/, "");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 25 ? Math.round(n * 100) : undefined;
}
