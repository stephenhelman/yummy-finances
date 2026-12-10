import type { NextConfig } from "next";
import { assertPreviewHasDatabase } from "./src/lib/preview-guard";

assertPreviewHasDatabase(process.env);

// cacheComponents / partialPrefetching are intentionally off: every page here is
// authenticated and dynamic, so there is nothing worth caching or prerendering.
const nextConfig: NextConfig = {
  // /api/preflight compares the DB's applied migrations with the migration folders,
  // so those files must be bundled into that function.
  // Bookmarks and old emails from before tenants had their own URLs. /api/admin/* is not affected.
  // Temporary (307) for the first release, so a rollback is not undone by browsers that cached them (DEPLOY.md).
  async redirects() {
    return [
      { source: "/admin/connect-bank", destination: "/t/shop/connections", permanent: false },
      { source: "/admin", destination: "/t/shop", permanent: false },
      { source: "/admin/:path*", destination: "/t/shop/:path*", permanent: false },
    ];
  },
  outputFileTracingIncludes: {
    "/api/preflight": ["./prisma/migrations/**/*"],
  },
  // Stops `next dev` writing "follow the CLI's upgrade instructions" into AGENTS.md. Upgrades are decided by a person.
  experimental: {
    agentUpgrade: false,
  },
};

export default nextConfig;
