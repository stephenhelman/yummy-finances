import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Database access (scripts/test-guards.ts proves these fire, and runs them as part of `npm test`).
// The raw client sees every tenant, so only src/lib/system/ may import it. Everything else is handed a client.
const rawClient = { regex: "(^|/)lib/db$|^\\.{1,2}/db$", message: "The raw client sees every tenant. Use the request's scope (requireTenant), or add the query to src/lib/system/." };
// A page, action or tenant API route gets its scope from the URL and the membership: it may not build one of its own.
const ownScope = { regex: "(^|/)system/(scope|tenant-db|tenant-banks|user-banks|tenant-settings|tenant-members|jobs-context)$", importNames: ["tenantScope", "systemScope", "tenantDb", "tenantBanks", "userBanks", "tenantSettings", "tenantMembers", "shopJob"], message: "Take the scope from requireTenant / requireTenantApi: it is built from the URL and the person's role." };

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/lib/system/**", "src/lib/db.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [rawClient] }] },
  },
  {
    files: ["src/app/t/**/*.{ts,tsx}", "src/app/api/t/**/*.{ts,tsx}", "src/app/banks/**/*.{ts,tsx}", "src/app/api/banks/**/*.{ts,tsx}", "src/components/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": ["error", { patterns: [rawClient, ownScope] }] },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
