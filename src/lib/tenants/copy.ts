// Which of a tenant's rules make sense anywhere else. A rule about one bank account, one account number or one person is
// about THAT tenant and is never offered for copying. Pure.
import { KINDS } from "@/lib/rules/types";

export type CopyableRule = { key: string; pattern: string; accounts: unknown; active: boolean; kind: string };

const ACCOUNT_NUMBER = /\b(CHK|SAV)\b/i;

export function isCopyableRule(r: CopyableRule): boolean {
  if (!r.active || !(KINDS as readonly string[]).includes(r.kind)) return false;
  if (Array.isArray(r.accounts) && r.accounts.length) return false; // scoped to particular accounts
  if (ACCOUNT_NUMBER.test(r.pattern)) return false; // names an account
  return !r.key.startsWith("zelle:") && !/ZELLE/i.test(r.pattern); // a person who was paid
}
