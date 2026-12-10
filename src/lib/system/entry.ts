// The few database reads that happen before there is a tenant: where "/" goes, and the proxy's cookie upgrade.
import { upgradedSession } from "@/lib/access";
import { db } from "@/lib/db";
import type { Session } from "@/lib/session";
import { homeTenantSlug } from "@/lib/system/home";

export const homeFor = (userId: string, remembered: string | undefined) => homeTenantSlug(db, userId, remembered);
export const sessionUpgrade = (session: Session) => upgradedSession(db, session);
