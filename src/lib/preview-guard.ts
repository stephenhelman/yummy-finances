// Vercel Preview deployments get no database: a pushed branch must never reach real data. This makes such a build
// stop with a clear reason instead of producing a deployment that fails page by page. No imports: next.config.ts uses it.

export function assertPreviewHasDatabase(env: Record<string, string | undefined>): void {
  if (env.VERCEL_ENV !== "preview" || env.DATABASE_URL?.trim()) return;
  throw new Error(
    "Preview build stopped: DATABASE_URL is not set. This is expected, Preview deployments get no database (DEPLOY.md, step 1). Nothing was built or connected.",
  );
}
