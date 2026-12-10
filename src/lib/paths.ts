// Every tenant page lives under /t/[slug]. Build links with these so the tenant is always in the URL.

/** "/t/shop", "/t/shop/review?month=2026-03". `sub` is "" or starts with "/" or "?". */
export const tenantPath = (slug: string, sub = ""): string => `/t/${slug}${sub}`;

/** The tenant's API routes (called by client components). */
export const tenantApiPath = (slug: string, sub: string): string => `/api/t/${slug}${sub}`;

/** A full link for anything that leaves the app (emails). */
export const appUrl = (path: string): string => `${(process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "")}${path}`;
